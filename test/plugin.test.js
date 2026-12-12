import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_NOTICE } from '../lib/detector.js'
import { apply, name } from '../lib/index.js'

/** Minimal cordis-like context that records registered listeners. */
function fakeContext({ agents, logger } = {}) {
  const listeners = new Map()
  const ctx = {
    logger: logger ?? { debug() {}, info() {}, warn() {}, error() {} },
    listeners,
    on(event, listener) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    get(service) {
      if (service === 'agents') return agents
      return undefined
    },
  }
  return ctx
}

/** Agent stub that records injected messages. */
function fakeAgent() {
  const injected = []
  return {
    injected,
    agent: {
      inject(message) {
        injected.push(message)
      },
    },
  }
}

/** Registry stub returning one fixed initiator. */
function fakeRegistry(agent) {
  return { currentInitiator: () => agent }
}

/** Build a sequence of streaming chunks from one text. */
function deltaChunks(text, type, size = 32) {
  const chunks = []
  for (let index = 0; index < text.length; index += size) {
    chunks.push({ type, index: chunks.length, text: text.slice(index, index + size) })
  }
  return chunks
}

/** Run a chunk list through the registered `llm/stream` listener. */
async function runStream(ctx, chunks) {
  const listener = ctx.listeners.get('llm/stream')
  assert.equal(typeof listener, 'function')
  async function* inner() {
    for (const chunk of chunks) yield chunk
  }
  const forwarded = []
  for await (const chunk of listener({}, () => inner())) forwarded.push(chunk)
  return forwarded
}

/** Final chunk of a stream, or undefined. */
function last(list) {
  return list[list.length - 1]
}

const LOOP = '我需要重新检查这个推导过程。'.repeat(40)
const STOP = { type: 'finish', reason: { kind: 'stop' } }

test('plugin exports a stable identity', () => {
  assert.equal(name, 'thinking-loop-guard')
  assert.equal(typeof apply, 'function')
})

test('healthy reasoning passes every chunk through untouched', async () => {
  const ctx = fakeContext({ agents: fakeRegistry(fakeAgent().agent) })
  apply(ctx, {})
  const chunks = [
    ...deltaChunks('让我先理清题意，再逐步推进。'.repeat(12), 'reasoning-delta'),
    ...deltaChunks('分别是：空数组、单元素以及重复值。', 'text-delta'),
    STOP,
  ]
  const forwarded = await runStream(ctx, chunks)
  assert.deepEqual(forwarded, chunks)
})

test('a repeated reasoning loop is cut and the model is told to continue', async () => {
  const { agent, injected } = fakeAgent()
  const ctx = fakeContext({ agents: fakeRegistry(agent) })
  apply(ctx, {})
  const chunks = [
    ...deltaChunks(LOOP, 'reasoning-delta'),
    { type: 'text-delta', index: 74, text: '最终答案。' },
    STOP,
  ]
  const forwarded = await runStream(ctx, chunks)

  assert.equal(last(forwarded).type, 'finish')
  assert.equal(last(forwarded).reason.kind, 'stop')
  assert.equal(forwarded.some(chunk => chunk.type === 'text-delta'), false)
  assert.equal(forwarded.length < chunks.length, true)

  assert.equal(injected.length, 1)
  const notice = injected[0]
  assert.equal(notice.role, 'user')
  assert.equal(notice.source.kind, 'thinking-loop-guard')
  assert.equal(typeof notice.id, 'string')
  assert.equal(notice.id.length > 0, true)
  assert.deepEqual(notice.content, [{ type: 'text', text: DEFAULT_NOTICE }])
})

test('without an agent in scope the stream is left untouched', async () => {
  const ctx = fakeContext({})
  apply(ctx, {})
  const chunks = [...deltaChunks(LOOP, 'reasoning-delta'), STOP]
  const forwarded = await runStream(ctx, chunks)
  assert.deepEqual(forwarded, chunks)
})

test('answer text is ignored by default', async () => {
  const ctx = fakeContext({ agents: fakeRegistry(fakeAgent().agent) })
  apply(ctx, {})
  const chunks = [...deltaChunks('再想想。'.repeat(200), 'text-delta'), STOP]
  const forwarded = await runStream(ctx, chunks)
  assert.deepEqual(forwarded, chunks)
})

test('opting text into channels guards the final answer too', async () => {
  const { agent, injected } = fakeAgent()
  const ctx = fakeContext({ agents: fakeRegistry(agent) })
  apply(ctx, { channels: ['reasoning', 'text'] })
  const chunks = [...deltaChunks('再想想。'.repeat(200), 'text-delta'), STOP]
  const forwarded = await runStream(ctx, chunks)
  assert.equal(last(forwarded).reason.kind, 'stop')
  assert.equal(injected.length, 1)
})

test('a custom notice text is delivered to the model', async () => {
  const { agent, injected } = fakeAgent()
  const ctx = fakeContext({ agents: fakeRegistry(agent) })
  apply(ctx, { message: '思考在打转，跳过它继续执行。' })
  const chunks = [...deltaChunks(LOOP, 'reasoning-delta'), STOP]
  await runStream(ctx, chunks)
  assert.deepEqual(injected[0].content, [{ type: 'text', text: '思考在打转，跳过它继续执行。' }])
})

test('a spent notice budget still stops the call, without a new notice', async () => {
  const { agent, injected } = fakeAgent()
  const ctx = fakeContext({ agents: fakeRegistry(agent) })
  apply(ctx, { maxNudges: 1 })

  const first = await runStream(ctx, [...deltaChunks(LOOP, 'reasoning-delta'), STOP])
  assert.equal(last(first).type, 'finish')
  assert.equal(injected.length, 1)

  const secondChunks = [...deltaChunks(LOOP, 'reasoning-delta'), STOP]
  const second = await runStream(ctx, secondChunks)
  assert.equal(last(second).type, 'finish')
  assert.equal(second.length < secondChunks.length, true, 'the call is still cut')
  assert.equal(injected.length, 1, 'no notice is queued once the budget is spent')
})

test('a user message resets the notice budget', async () => {
  const { agent, injected } = fakeAgent()
  const ctx = fakeContext({ agents: fakeRegistry(agent) })
  apply(ctx, { maxNudges: 1 })

  await runStream(ctx, [...deltaChunks(LOOP, 'reasoning-delta'), STOP])
  assert.equal(injected.length, 1)

  const preStep = ctx.listeners.get('agent/pre-step')
  assert.equal(typeof preStep, 'function')
  const decision = { kind: 'accept', messages: [] }
  assert.equal(
    await preStep({ agent, messages: [{ role: 'user', source: { kind: 'user' } }] }, () => decision),
    decision,
    'pre-step must hand the next decision back to the waterfall',
  )

  const chunks = [...deltaChunks(LOOP, 'reasoning-delta'), STOP]
  const forwarded = await runStream(ctx, chunks)
  assert.equal(last(forwarded).type, 'finish')
  assert.equal(injected.length, 2)
})

test('an agent that cannot take a notice never has its stream cut', async () => {
  const ctx = fakeContext({ agents: fakeRegistry({}) })
  apply(ctx, {})
  const chunks = [...deltaChunks(LOOP, 'reasoning-delta'), STOP]
  const forwarded = await runStream(ctx, chunks)
  assert.deepEqual(forwarded, chunks)
})

test('junk config neither throws nor disables the guard', async () => {
  const { agent, injected } = fakeAgent()
  const ctx = fakeContext({ agents: fakeRegistry(agent) })
  apply(ctx, { channels: 'text', minRepeats: 'many', nearWindow: -1, message: 42, bufferLimit: 0 })
  const chunks = [...deltaChunks(LOOP, 'reasoning-delta'), STOP]
  const forwarded = await runStream(ctx, chunks)
  assert.equal(last(forwarded).reason.kind, 'stop')
  assert.deepEqual(injected[0].content, [{ type: 'text', text: DEFAULT_NOTICE }])
})

test('a broken logger cannot break the guard', async () => {
  const broken = {
    debug() { throw new Error('boom') },
    info() { throw new Error('boom') },
    warn() { throw new Error('boom') },
    error() { throw new Error('boom') },
  }
  const { agent, injected } = fakeAgent()
  const ctx = fakeContext({ agents: fakeRegistry(agent), logger: broken })
  apply(ctx, {})
  const chunks = [...deltaChunks(LOOP, 'reasoning-delta'), STOP]
  await runStream(ctx, chunks)
  assert.equal(injected.length, 1)
})