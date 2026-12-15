import { __test } from '../index.js'

const { pendingToolCall } = __test
const failures = []
const check = (condition, message) => {
  if (!condition) failures.push(message)
}

const event = (type, data, time) => ({ type, data, time })

// 1. finished tool call -> nothing pending
check(
  pendingToolCall({ log: [event('turn/start', {}, 1), event('tool/call', { callId: 'a', name: 'pwsh' }, 2), event('tool/result', { toolCallId: 'a' }, 3)] }) === undefined,
  'a finished tool call must not look pending',
)

// 2. stuck tool call -> pending with its own timestamp
const stuck = pendingToolCall({ log: [event('turn/start', {}, 1), event('tool/call', { callId: 'b', name: 'pwsh' }, 1000)] })
check(stuck?.callId === 'b' && stuck?.tool === 'pwsh' && stuck?.time === 1000, 'a stuck tool call should be reported')

// 3. parallel calls: the oldest unanswered one wins
const parallel = pendingToolCall({
  log: [
    event('turn/start', {}, 1),
    event('tool/call', { callId: 'c', name: 'read' }, 100),
    event('tool/call', { callId: 'd', name: 'grep' }, 200),
    event('tool/result', { toolCallId: 'd' }, 300),
  ],
})
check(parallel?.callId === 'c', 'the oldest unanswered parallel call should win, got ' + JSON.stringify(parallel))

// 4. a closed turn is ignored
check(
  pendingToolCall({ log: [event('tool/call', { callId: 'e', name: 'pwsh' }, 1), event('turn/end', {}, 2)] }) === undefined,
  'a closed turn must not look pending',
)

// 5. no log at all
check(pendingToolCall(undefined) === undefined, 'a missing session must not throw')

if (failures.length > 0) {
  console.error('FAIL')
  for (const failure of failures) console.error(' - ' + failure)
  process.exit(1)
}
console.log('PASS: pending tool-call detection (finished, stuck, parallel, closed turn, missing session)')
