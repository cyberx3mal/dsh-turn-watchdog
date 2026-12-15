/**
 * Turn watchdog — cancels a turn whose tool call has been stuck for too long.
 *
 * Why it exists: DSH's tool timeout wrapper arms `timeoutMs` and maps its own
 * expiry to TOOL_TIMEOUT, but it deliberately never abandons a tool promise
 * (`dsh-tool-call-timeout-policy`: "without racing or abandoning the tool
 * promise"). A tool that hangs and ignores `exec.signal` therefore keeps the
 * turn "running" forever, and the Stop button cannot finish it either.
 *
 * The watchdog only acts on a *pending tool call* (a `tool/call` with no
 * matching `tool/result` inside the open turn), so a model that is simply
 * thinking for a long time is left alone — that case is covered by the LLM
 * stream idle watchdog.
 *
 * @module @local/turn-watchdog
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'turn-watchdog'

/** Agent registry: `ctx.agents.list()` and `agent.cancel()`. */
export const inject = ['agents']

/** Minutes a tool call may stay unanswered before the turn is cancelled. */
const DEFAULT_IDLE_MINUTES = 20
/** How often the watchdog samples the live agents. */
const DEFAULT_POLL_SECONDS = 30
/** How many trailing log events one scan looks at. */
const SCAN_LIMIT = 400
/** Set by the last activation: lets the local test drive one poll. */
let lastTick

/**
 * Path of the plain-text action log the watchdog appends to.
 * @returns the log path under the DSH home.
 */
function logPath() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'turn-watchdog.log')
}

/**
 * Append one line to the watchdog log; logging must never break a turn.
 * @param line - the message.
 */
function log(line) {
  try {
    const file = logPath()
    mkdirSync(join(file, '..'), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    // A missing/unwritable log must not affect the Harness.
  }
}

/**
 * Find the oldest tool call of the open turn that never received a result.
 * @param session - live Session of the running Agent.
 * @returns `{ callId, tool, time }`, or undefined when nothing is pending.
 */
function pendingToolCall(session) {
  const events = session?.log
  if (!Array.isArray(events) || events.length === 0) return undefined
  const resolved = new Set()
  const pending = new Map()
  const start = Math.max(0, events.length - SCAN_LIMIT)
  for (let index = events.length - 1; index >= start; index -= 1) {
    const event = events[index]
    if (event === null || typeof event !== 'object') continue
    const type = event.type
    if (type === 'turn/end') break
    if (type === 'tool/result') {
      const callId = event.data?.toolCallId ?? event.data?.callId ?? event.data?.source?.callId
      if (callId !== undefined) resolved.add(String(callId))
      continue
    }
    if (type === 'tool/call') {
      const callId = event.data?.callId
      if (callId === undefined) continue
      if (resolved.has(String(callId))) continue
      pending.set(String(callId), {
        callId: String(callId),
        tool: typeof event.data?.name === 'string' ? event.data.name : 'unknown',
        time: typeof event.time === 'number' ? event.time : Date.now(),
      })
    }
  }
  if (pending.size === 0) return undefined
  return [...pending.values()].sort((left, right) => left.time - right.time)[0]
}

/**
 * Append an ignorable plugin record to the session log (best effort): it never
 * reaches the model surface, but it survives resume and explains later why the
 * turn stopped.
 * @param session - the Session that received the cancellation.
 * @param data - JSON payload describing the stuck call.
 */
async function noteCancellation(session, data) {
  try {
    const sessionModule = await import('@deepseek-ai/dsh-session')
    sessionModule.appendPluginRecord?.(session, 'plugin:turn-watchdog/cancel', data)
  } catch {
    // The record is diagnostic only; a Harness without the export still works.
  }
}

/**
 * Watch live agents and cancel a turn stuck on one unanswered tool call.
 * @param ctx - Host context carrying the injected services.
 * @param config - row configuration: `idleMinutes`, `pollSeconds`, `enabled`.
 */
export function apply(ctx, config = {}) {
  if (config !== null && typeof config === 'object' && config.enabled === false) return

  const idleMinutes = Number.isFinite(Number(config?.idleMinutes)) && Number(config.idleMinutes) > 0
    ? Number(config.idleMinutes)
    : DEFAULT_IDLE_MINUTES
  const pollSeconds = Number.isFinite(Number(config?.pollSeconds)) && Number(config.pollSeconds) >= 5
    ? Number(config.pollSeconds)
    : DEFAULT_POLL_SECONDS
  const idleMs = idleMinutes * 60_000
  /** Sessions cancelled by this plugin, so one turn is cancelled once. */
  const cancelled = new Map()
  /** Recent cancellations handed to the UI banner; newest last. */
  const recent = []
  let eventId = 0
  lastTick = () => tick()

  const tick = () => {
    let agents
    try {
      agents = ctx.agents.list()
    } catch {
      return
    }
    for (const agent of agents) {
      const session = agent?.session
      const sessionId = typeof session?.id === 'string' ? session.id : undefined
      if (sessionId === undefined) continue
      if (agent.status !== 'running') {
        cancelled.delete(sessionId)
        continue
      }
      const pending = pendingToolCall(session)
      if (pending === undefined) continue
      const idle = Date.now() - pending.time
      // A tool that declares its own, longer deadline is not cut short by ours.
      let limit = idleMs
      try {
        const declared = ctx.tools?.get?.(pending.tool, agent)?.timeoutMs
        if (Number.isFinite(declared) && declared > 0) limit = Math.max(limit, declared + 60_000)
      } catch {
        // No tool registry in this composition: keep the configured limit.
      }
      if (idle < limit) continue
      if (cancelled.get(sessionId) === pending.callId) continue
      cancelled.set(sessionId, pending.callId)
      const minutes = Math.round(idle / 60_000)
      log(`cancel session=${sessionId} tool=${pending.tool} call=${pending.callId} idle=${minutes}m limit=${Math.round(limit / 60_000)}m`)
      try {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
      } catch (error) {
        log(`cancel failed session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      void noteCancellation(session, {
        sessionId,
        toolCallId: pending.callId,
        tool: pending.tool,
        idleMs: idle,
        limitMs: limit,
      })
      eventId += 1
      recent.push({
        id: eventId,
        at: Date.now(),
        sessionId,
        tool: pending.tool,
        idleMinutes: minutes,
        limitMinutes: Math.round(limit / 60_000),
      })
      if (recent.length > 20) recent.shift()
    }
  }

  const timer = setInterval(tick, pollSeconds * 1000)
  if (typeof timer.unref === 'function') timer.unref()
  ctx.effect(() => () => clearInterval(timer), 'turn-watchdog: poll')
  registerEventsRoute(ctx, () => ({ next: eventId, events: recent }))
  log(`started idleMinutes=${idleMinutes} pollSeconds=${pollSeconds}`)
}

/**
 * Publish recent cancellations for the client banner at `/turn-watchdog/events`.
 * @param ctx - Host context; the route exists only when a web server is present.
 * @param snapshot - returns `{ next, events }` for the current state.
 */
function registerEventsRoute(ctx, snapshot) {
  let server
  try {
    server = ctx.get('webServer')
  } catch {
    return
  }
  if (server === undefined || server === null || typeof server.register !== 'function') return
  const handler = (request, response) => {
    const send = (status, value) => {
      const body = JSON.stringify(value)
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body),
      })
      response.end(body)
    }
    const remote = request.socket?.remoteAddress ?? ''
    const loopback = remote === '' || remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
    if (!loopback) {
      send(403, { error: 'turn-watchdog: this endpoint accepts local requests only' })
      return
    }
    if (request.method !== 'GET') {
      send(405, { error: 'method not allowed' })
      return
    }
    const url = new URL(request.url ?? '/', 'http://localhost')
    const since = Number(url.searchParams.get('since') ?? 0)
    const state = snapshot()
    const events = Number.isFinite(since) && since > 0 ? state.events.filter(event => event.id > since) : []
    send(200, { next: state.next, events })
  }
  try {
    ctx.effect(() => server.register({ kind: 'prefix', path: '/turn-watchdog', handler }), 'turn-watchdog: http api')
  } catch {
    // A composition without a web server keeps the watchdog host-only.
  }
}

/** Internals exposed for the local verification script. */
export const __test = { pendingToolCall, registerEventsRoute, tick: () => lastTick?.() }
