import { __test } from '../index.js'

const failures = []
const check = (condition, message) => {
  if (!condition) failures.push(message)
}

/** Fake Host context capturing the registered route handler. */
function makeContext() {
  const effects = []
  const state = { handler: undefined }
  const ctx = {
    get(name) {
      if (name !== 'webServer') return undefined
      return {
        register(options) {
          state.handler = options.handler
          return () => {}
        },
      }
    },
    effect(register) {
      effects.push(register())
      return () => {}
    },
  }
  return { ctx, state }
}

/** Fake HTTP request/response pair. */
function call(handler, { method = 'GET', url = '/turn-watchdog/events', remote = '127.0.0.1' } = {}) {
  const response = {
    status: 0,
    headers: undefined,
    body: undefined,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    end(body) {
      this.body = body
    },
  }
  handler({ method, url, socket: { remoteAddress: remote }, headers: { host: '127.0.0.1:1234' } }, response)
  return { status: response.status, json: response.body === undefined ? undefined : JSON.parse(response.body) }
}

const { ctx, state } = makeContext()
__test.registerEventsRoute(ctx, () => ({
  next: 2,
  events: [
    { id: 1, tool: 'read', idleMinutes: 3, limitMinutes: 20 },
    { id: 2, tool: 'pwsh', idleMinutes: 21, limitMinutes: 20 },
  ],
}))
check(typeof state.handler === 'function', 'the route should be registered when a web server exists')

// 1. Only events newer than `since` are returned.
const first = call(state.handler, { url: '/turn-watchdog/events?since=1' })
check(first.status === 200, 'a loopback GET should succeed, got ' + first.status)
check(first.json?.next === 2, 'the response should carry the latest id')
check(first.json?.events?.length === 1 && first.json.events[0].id === 2, 'only newer events should be returned')

// 2. No `since` means no replay of old events.
const plain = call(state.handler, { url: '/turn-watchdog/events' })
check(plain.json?.events?.length === 0, 'a fresh client should not replay old events')

// 3. A non-loopback caller is refused.
const remote = call(state.handler, { remote: '10.0.0.5' })
check(remote.status === 403, 'a remote caller should be refused, got ' + remote.status)

// 4. A wrong method is refused.
const post = call(state.handler, { method: 'POST' })
check(post.status === 405, 'a POST should be refused, got ' + post.status)

// 5. A composition without a web server registers nothing and does not throw.
const bare = { get: () => undefined, effect: () => () => {} }
__test.registerEventsRoute(bare, () => ({ next: 0, events: [] }))

if (failures.length > 0) {
  console.error('FAIL')
  for (const failure of failures) console.error(' - ' + failure)
  process.exit(1)
}
console.log('PASS: events route (since filter, no replay, loopback only, method guard, serverless composition)')
