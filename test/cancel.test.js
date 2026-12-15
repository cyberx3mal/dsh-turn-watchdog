import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'watchdog-test-'))

const { apply, __test } = await import('../index.js')

const failures = []
const check = (condition, message) => {
  if (!condition) failures.push(message)
}

const now = Date.now()
const minute = 60_000

/** Fake agent carrying a session whose tool call never returned. */
function makeAgent(id, idleMinutes, status = 'running') {
  return {
    status,
    session: {
      id,
      log: [
        { type: 'turn/start', time: now - idleMinutes * minute - 1000, data: {} },
        { type: 'tool/call', time: now - idleMinutes * minute, data: { callId: 'call-1', name: 'pwsh' } },
      ],
    },
    cancel(cause, options) {
      this.calls.push({ cause, options })
    },
    calls: [],
  }
}

const cancelled = []
const disposers = []
const ctx = {
  agents: {
    list: () => cancelled,
  },
  effect(register) {
    disposers.push(register())
    return () => {}
  },
}

// 1. A stuck call beyond the limit is cancelled once; a second poll does not repeat it.
const stuck = makeAgent('session-stuck', 25)
cancelled.push(stuck)
apply(ctx, { idleMinutes: 20, pollSeconds: 3600 })
__test.tick()
check(stuck.calls.length === 1, 'a stuck tool call should be cancelled once, got ' + stuck.calls.length)
check(stuck.calls[0]?.options?.keepInbox === true, 'the cancel should keep the pending inbox')
__test.tick()
check(stuck.calls.length === 1, 'the same stalled call must not be cancelled twice, got ' + stuck.calls.length)

// 2. A call well under the limit is left alone.
const fresh = makeAgent('session-fresh', 2)
cancelled.push(fresh)
__test.tick()
check(fresh.calls.length === 0, 'a recent tool call must not be cancelled')

// 3. A finished turn with no pending call is ignored.
const finished = {
  status: 'running',
  session: {
    id: 'session-finished',
    log: [
      { type: 'tool/call', time: now - 40 * minute, data: { callId: 'call-2', name: 'read' } },
      { type: 'tool/result', time: now - 39 * minute, data: { toolCallId: 'call-2' } },
    ],
  },
  calls: [],
  cancel() {
    this.calls.push(1)
  },
}
cancelled.push(finished)
__test.tick()
check(finished.calls.length === 0, 'a finished tool call must not be cancelled')

// 4. A non-running agent is skipped.
const idleAgent = makeAgent('session-idle', 90, 'idle')
cancelled.push(idleAgent)
__test.tick()
check(idleAgent.calls.length === 0, 'an idle agent must not be cancelled')

// 5. The action is logged with the tool, call id and measured idle time.
const logText = readFileSync(join(process.env.DSH_HOME, 'turn-watchdog.log'), 'utf8')
check(logText.includes('cancel session=session-stuck tool=pwsh call=call-1'), 'the cancellation should be logged, got: ' + logText)

for (const dispose of disposers) if (typeof dispose === 'function') dispose()

if (failures.length > 0) {
  console.error('FAIL')
  for (const failure of failures) console.error(' - ' + failure)
  process.exit(1)
}
console.log('PASS: watchdog cancels once, keeps the inbox, skips fresh calls, finished calls, idle agents, and logs the action')
