import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  CHANNELS,
  DEFAULT_NOTICE,
  DEFAULT_OPTIONS,
  RepetitionDetector,
  normalizeOptions,
  similarity,
} from '../lib/detector.js'

/**
 * Feed text into a detector in fixed-size chunks.
 * @param {RepetitionDetector} detector - detector under test.
 * @param {string} text - text to stream.
 * @param {number} [size] - chunk size.
 * @param {'reasoning' | 'text'} [channel] - channel to feed.
 * @returns {import('../lib/detector.js').RepetitionHit | null} first hit.
 */
function feed(detector, text, size = 32, channel = 'reasoning') {
  for (let index = 0; index < text.length; index += size) {
    const hit = detector.push(channel, text.slice(index, index + size))
    if (hit !== null) return hit
  }
  return null
}

/** Varying, loop-free reasoning prose used as a negative control. */
const VARIED = [
  '先界定问题：给定数组与目标值，需要判断是否存在两数之和等于目标。',
  '常见思路是用哈希表记录已访问值，遍历时查询补数是否出现过。',
  '边界情况包括空数组、单元素数组以及重复值，重复值不影响正确性。',
  '复杂度方面，时间与空间都是线性，相比排序加双指针的双对数方案更省时。',
  '最后写一组对照用例：命中、未命中、全部相同、极值相邻，逐一验证。',
].join('\n')

/** Longer prose with no repeated sentence, safe for window comparisons. */
const UNIQUE = [
  '把题意翻译成约束：数组长度不超过十万，元素绝对值小于一亿，目标值落在和的范围内。',
  '直接暴力需要平方级比较，规模一大就会超时，因此必须换取更紧凑的查找结构。',
  '哈希表在插入前先查询，一旦命中就立刻返回下标，顺序天然满足先出现者优先。',
  '若允许排序，另一种稳定做法是排序后左右夹逼，代价是对数因子与下标语义变化。',
  '需要澄清重复元素：同一元素不能使用两次，但值相等的不同下标可以配对。',
  '若目标为偶数，要防止把单个元素与自己相加，查询必须发生在插入之前。',
  '空输入与单元素输入都没有解，提前返回空数组比循环体内判断更清晰。',
  '整数溢出在部分语言里需要留意，好在题目保证结果不超过三十二位有符号范围。',
  '测试时覆盖正数、负数与零的混合，验证补数方向在两侧都成立。',
  '性能上还要考虑哈希冲突，最坏情形退化为线性扫描，但均摊摊还是常数。',
  '接口返回下标而不是元素值，因此返回前要确认两个下标严格不同。',
  '如果把结果集去重，就要额外记录字典序最小的那组，避免无序集合带来的抖动。',
  '解释器模式便于把规则写成声明，但解析开销在热路径上不可忽视。',
  '最终选择的实现以可读性优先，辅以命中率统计来确定是否值得进一步优化。',
  '文档里注明复杂度与边界，方便后续调用方在性能敏感场景里做出取舍。',
  '审阅阶段再补一组随机对拍脚本，用暴力解作为参照物做交叉验证。',
].join('\n')

test('defaults are frozen and keep reasoning-only detection', () => {
  assert.equal(Object.isFrozen(DEFAULT_OPTIONS), true)
  assert.deepEqual([...DEFAULT_OPTIONS.channels], ['reasoning'])
  assert.deepEqual([...CHANNELS], ['reasoning', 'text'])
  assert.equal(DEFAULT_NOTICE.includes('出现了重复'), true)
})

test('normalizeOptions ignores junk and clamps values', () => {
  const options = normalizeOptions({
    channels: ['nope', 'text', 'text'],
    minRepeats: -4,
    nearSimilarity: 7,
    nearWindow: 1,
    minUnit: 400,
    maxUnit: 16,
  })
  assert.deepEqual([...options.channels], ['text'])
  assert.equal(options.minRepeats, 2)
  assert.equal(options.nearSimilarity, 1)
  assert.equal(options.nearWindow, 40)
  assert.equal(options.maxUnit, options.minUnit)
  assert.equal(options.bufferLimit >= options.maxUnit * options.minRepeats, true)
})

test('normalizeOptions tolerates non-object configs', () => {
  for (const raw of [undefined, null, 0, 'x', []]) {
    const options = normalizeOptions(raw)
    assert.deepEqual([...options.channels], ['reasoning'])
  }
})

/** Real reasoning recorded from the reported looping session (first 20K chars). */
const REPORTED_LOOP = readFileSync(new URL('./fixtures/looping-reasoning.txt', import.meta.url), 'utf8')

/** Real reasoning from the session that was falsely stopped by a phrase tic. */
const TIC_REASONING = readFileSync(new URL('./fixtures/tic-reasoning.txt', import.meta.url), 'utf8')

/** The tic text plus the final occurrence that the reported stream carried. */
const TIC_LIVE = readFileSync(new URL('./fixtures/tic-live-reasoning.txt', import.meta.url), 'utf8')

/** Real reasoning from a healthy step of the same model and session. */
const NATURAL_REASONING = readFileSync(new URL('./fixtures/natural-reasoning.txt', import.meta.url), 'utf8')

test('the reported rotating loop is detected before it floods the context', () => {
  const detector = new RepetitionDetector(normalizeOptions({}))
  let hit = null
  let at = 0
  for (let index = 0; index < REPORTED_LOOP.length && hit === null; index += 96) {
    hit = detector.push('reasoning', REPORTED_LOOP.slice(index, index + 96))
    at = index + 96
  }
  assert.notEqual(hit, null)
  assert.equal(at < 12000, true, `expected a hit before 12K chars, got ${at}`)
})

test('a phrase tic spread through advancing analysis is not a loop', () => {
  const detector = new RepetitionDetector(normalizeOptions({}))
  assert.equal(feed(detector, TIC_REASONING, 32), null)
})

test('the exact streamed tic text is not a loop either', () => {
  const detector = new RepetitionDetector(normalizeOptions({}))
  assert.equal(feed(detector, TIC_LIVE, 32), null)
})

test('healthy reasoning from the same model is never flagged', () => {
  const detector = new RepetitionDetector(normalizeOptions({}))
  assert.equal(feed(detector, NATURAL_REASONING, 96), null)
})

test('a rotation of distinct rewording variants trips the window check', () => {
  const variants = [
    '让我再看一下瓦片渲染相关的代码确认一下。',
    '我需要重新阅读绘制函数附近的实现细节。',
    '这里应该先去查看图集是如何被切分的。',
    '先把注意力放回绘制入口再继续排查问题。',
    '这一块的纹理坐标计算方式还需要再确认。',
    '我想再核对一次帧索引到区域的映射关系。',
    '先确认这段绘制循环的实际执行顺序。',
  ]
  const rotation = Array.from({ length: 200 }, (_, index) => variants[index % variants.length] + `第${index}次核对。`).join('')
  const detector = new RepetitionDetector(normalizeOptions({}))
  const hit = feed(detector, rotation, 48)
  assert.notEqual(hit, null)
  assert.equal(hit.kind, 'degenerate-window')
})

test('varied reasoning prose never counts as a repetition', () => {
  const detector = new RepetitionDetector(normalizeOptions({ nearDuplicate: true }))
  assert.equal(feed(detector, UNIQUE), null)
})

test('a verbatim Chinese loop is detected as a tandem repeat', () => {
  const detector = new RepetitionDetector(normalizeOptions({ nearDuplicate: false }))
  const hit = feed(detector, '我需要重新检查这个推导过程。'.repeat(40))
  assert.notEqual(hit, null)
  assert.equal(hit.kind, 'exact-repeat')
  assert.equal(hit.unitLength, 14)
  assert.equal(hit.repeats >= 3, true)
  assert.equal(DEFAULT_NOTICE.length > 0, true)
})

test('a verbatim English loop is detected as a tandem repeat', () => {
  const detector = new RepetitionDetector(normalizeOptions({ nearDuplicate: false }))
  const hit = feed(detector, 'Let me reconsider this step.\n'.repeat(30))
  assert.notEqual(hit, null)
  assert.equal(['exact-repeat', 'sentence-loop'].includes(hit.kind), true)
  assert.equal(hit.chars >= 240, true)
})

test('a loop with a short unit is detected through near-duplicate windows', () => {
  const detector = new RepetitionDetector(normalizeOptions())
  const hit = feed(detector, '再想想。'.repeat(200))
  assert.notEqual(hit, null)
  assert.equal(hit.kind, 'near-duplicate')
  assert.equal(hit.chars >= 240, true)
})

test('a reworded loop that only changes a number is detected', () => {
  const detector = new RepetitionDetector(normalizeOptions())
  const base = '\u7b2c'.concat('一段重复的推导说明，用来验证相邻窗口几乎相同的情况会被识别出来，因为只有数字在变化。')
  let output = ''
  for (let index = 0; output.length < 4000; index += 1) {
    output += `${base}编号=${index % 10}。`
  }
  const hit = feed(detector, output, 40)
  assert.notEqual(hit, null)
  if (hit.kind === 'near-duplicate') assert.equal(hit.similarity >= 0.94, true)
})

test('repeating a phrase twice is not enough to trigger', () => {
  const detector = new RepetitionDetector(normalizeOptions())
  const hit = feed(detector, `前言。${VARIED}注意边界条件，空输入直接返回。`.concat(
    '注意边界条件，空输入直接返回。注意边界条件，空输入直接返回。',
  ))
  assert.equal(hit, null)
})

test('two long paragraphs repeated once stay silent', () => {
  const paragraph = VARIED
  const detector = new RepetitionDetector(normalizeOptions())
  assert.equal(feed(detector, `${paragraph}\n${paragraph}\n`), null)
})

test('channels gate which deltas are inspected', () => {
  const loop = '再想想。'.repeat(200)
  const options = normalizeOptions()
  const reasoningOnly = new RepetitionDetector(options)
  assert.notEqual(feed(reasoningOnly, loop, 32, 'reasoning'), null)

  const guarded = new RepetitionDetector(options)
  assert.equal(feed(guarded, loop, 32, 'text'), null)
})

test('similarity is symmetric and bounded', () => {
  assert.equal(similarity('abcdef', 'abcdef'), 1)
  assert.equal(similarity('abcdef', 'abcdef'.split('').reverse().join('')), similarity('fedcba', 'abcdef'))
  assert.equal(similarity('', 'abc'), 0)
  assert.equal(similarity('abcd', 'abce') >= 0.5, true)
})

test('a detector tracks each enabled channel independently', () => {
  const detector = new RepetitionDetector(normalizeOptions({ channels: ['reasoning', 'text'] }))
  const loop = '再想想。'.repeat(200)
  const reasoningHit = feed(detector, loop, 32, 'reasoning')
  assert.notEqual(reasoningHit, null)
  const textHit = feed(detector, loop, 32, 'text')
  assert.notEqual(textHit, null)
})

test('a looped answer is caught once it exceeds the window', () => {
  const detector = new RepetitionDetector(normalizeOptions({ channels: ['text'] }))
  const answer = '函数返回四个分区的最小值，随后取其中的最大者作为答案。'
  assert.equal(feed(detector, answer, 32, 'text'), null)
  assert.notEqual(feed(detector, answer.repeat(40), 32, 'text'), null)
})
test('a rotating pool of long sentences is a sentence loop', () => {
  const rotation = [
    'Hmm — hmm — OK — I keep going in circles here.',
    'Let me reconsider — maybe the issue is that the field is misread.',
    'Let me try a completely different approach to the same problem.',
    'Hmm — hmm — OK — I really need to break this loop right now.',
    'Let me look at the file and try to find the structure directly.',
  ]
  const text = Array.from({ length: 80 }, (_value, index) => rotation[index % rotation.length]).join('\n')
  const detector = new RepetitionDetector(normalizeOptions({}))
  const hit = feed(detector, text)
  assert.notEqual(hit, null)
  assert.equal(['exact-repeat', 'sentence-loop'].includes(hit.kind), true)
  assert.equal(hit.repeats >= 3, true)
  assert.equal(hit.chars >= 240, true)
})

test('three repeats of one sentence stay quiet', () => {
  const text = [
    'Let me check the file one more time.',
    'Let me check the file one more time.',
    'Let me check the file one more time.',
    'Now I will read the header and write the summary.',
  ].join('\n')
  const detector = new RepetitionDetector(normalizeOptions({}))
  assert.equal(feed(detector, text), null)
})

test('short repeated lines never count as sentences', () => {
  const text = Array.from({ length: 40 }, (_value, index) => `Log line number ${index} here.`).join('\n')
  const detector = new RepetitionDetector(normalizeOptions({}))
  assert.equal(feed(detector, text), null)
})
