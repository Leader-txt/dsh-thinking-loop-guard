/**
 * Pure repetition detection for one streaming model call.
 *
 * The detector is deliberately stateful but dependency-free: it keeps a bounded
 * tail of one channel (reasoning or text), buffers a small pending count, and
 * answers {@link RepetitionDetector#push} with a hit description or `null`.
 *
 * Two independent signals are combined:
 *
 * - **Tandem repeat** — the last `probeLength` characters occur again one period
 *   earlier, and the tail then verifies as at least `minRepeats` identical
 *   consecutive copies of that period, covering at least `minRepeatedChars`
 *   characters. This is the classic decoding loop ("再想想。再想想。再想想。…"),
 *   independent of any fixed unit size.
 * - **Near-duplicate windows** — consecutive non-overlapping windows of
 *   `nearWindow` characters are almost the same text (trigram Dice similarity
 *   above `nearSimilarity`). This catches loops that reword a sentence or
 *   increment a number instead of copying bytes.
 *
 * @module dsh-thinking-loop-guard/detector
 */

/** Default Chinese notice passed to the model when a loop is stopped. */
export const DEFAULT_NOTICE = '系统提示：检测到你上一步的思考内容出现了重复（同一句话反复出现）。'
  + '请立即停止重复思考，直接基于已有信息继续执行任务，不要复述之前的推理。'

/** Channels the detector can inspect, keyed by StreamChunk delta type. */
export const CHANNELS = Object.freeze(['reasoning', 'text'])

/** Length of the suffix probe used to discover the repeat period. */
const PROBE_LENGTH = 24

/** Tuning defaults. Frozen so consumers cannot mutate shared state. */
export const DEFAULT_OPTIONS = Object.freeze({
  channels: Object.freeze(['reasoning']),
  minRepeats: 3,
  minRepeatedChars: 240,
  minUnit: 6,
  maxUnit: 400,
  nearDuplicate: true,
  nearWindow: 240,
  nearSimilarity: 0.94,
  nearRepeats: 2,
  degenerateWindow: 3000,
  degenerateTrigram: 0.26,
  degenerateSentence: 0.82,
  degenerateChecks: 2,
  minSentenceLength: 24,
  sentenceRepeats: 5,
  sentenceWindow: 2000,
  bufferLimit: 8192,
  checkInterval: 24,
})

/**
 * Read a finite integer from untrusted configuration.
 * @param {unknown} value - candidate value.
 * @param {number} fallback - value used when the candidate is unusable.
 * @param {number} min - smallest accepted value.
 * @returns {number} the clamped integer.
 */
function integer(value, fallback, min) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.floor(value))
}

/**
 * Read a ratio in `[0, 1]` from untrusted configuration.
 * @param {unknown} value - candidate value.
 * @param {number} fallback - value used when the candidate is unusable.
 * @returns {number} the clamped ratio.
 */
function ratio(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(1, Math.max(0, value))
}

/**
 * Validate and clamp a plugin config block into detector options.
 * Unknown fields are ignored and unusable values fall back to the defaults.
 * @param {unknown} raw - the plugin config value.
 * @returns {Readonly<typeof DEFAULT_OPTIONS>} frozen options.
 */
export function normalizeOptions(raw) {
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}

  const configuredChannels = Array.isArray(input.channels)
    ? input.channels.filter(channel => typeof channel === 'string' && CHANNELS.includes(channel))
    : []
  const channels = configuredChannels.length > 0
    ? [...new Set(configuredChannels)]
    : [...DEFAULT_OPTIONS.channels]

  const minUnit = integer(input.minUnit, DEFAULT_OPTIONS.minUnit, 2)
  const maxUnit = Math.max(minUnit, integer(input.maxUnit, DEFAULT_OPTIONS.maxUnit, 16))
  const minRepeats = integer(input.minRepeats, DEFAULT_OPTIONS.minRepeats, 2)
  const nearWindow = integer(input.nearWindow, DEFAULT_OPTIONS.nearWindow, 40)
  const degenerateWindow = integer(input.degenerateWindow, DEFAULT_OPTIONS.degenerateWindow, 2400)
  const neededSpan = Math.max(
    maxUnit * minRepeats,
    nearWindow * (integer(input.nearRepeats, DEFAULT_OPTIONS.nearRepeats, 1) + 1),
    degenerateWindow,
  )

  return Object.freeze({
    channels: Object.freeze(channels),
    minRepeats,
    minRepeatedChars: integer(input.minRepeatedChars, DEFAULT_OPTIONS.minRepeatedChars, 16),
    minUnit,
    maxUnit,
    nearDuplicate: input.nearDuplicate !== false,
    nearWindow,
    nearSimilarity: ratio(input.nearSimilarity, DEFAULT_OPTIONS.nearSimilarity),
    nearRepeats: integer(input.nearRepeats, DEFAULT_OPTIONS.nearRepeats, 1),
    degenerateWindow,
    degenerateTrigram: ratio(input.degenerateTrigram, DEFAULT_OPTIONS.degenerateTrigram),
    degenerateSentence: ratio(input.degenerateSentence, DEFAULT_OPTIONS.degenerateSentence),
    degenerateChecks: integer(input.degenerateChecks, DEFAULT_OPTIONS.degenerateChecks, 1),
    minSentenceLength: integer(input.minSentenceLength, DEFAULT_OPTIONS.minSentenceLength, 8),
    sentenceRepeats: integer(input.sentenceRepeats, DEFAULT_OPTIONS.sentenceRepeats, 2),
    sentenceWindow: integer(input.sentenceWindow, DEFAULT_OPTIONS.sentenceWindow, 1000),
    bufferLimit: Math.max(integer(input.bufferLimit, DEFAULT_OPTIONS.bufferLimit, 512), neededSpan, PROBE_LENGTH * 2),
    checkInterval: integer(input.checkInterval, DEFAULT_OPTIONS.checkInterval, 1),
  })
}

/**
 * Normalize text for similarity comparison: case-fold and collapse whitespace.
 * @param {string} text - raw window text.
 * @returns {string} comparable text.
 */
function comparable(text) {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * Count character trigrams of a string.
 * @param {string} text - comparable text.
 * @returns {Map<string, number>} trigram counts.
 */
function trigrams(text) {
  const counts = new Map()
  for (let index = 0; index + 3 <= text.length; index += 1) {
    const gram = text.slice(index, index + 3)
    counts.set(gram, (counts.get(gram) ?? 0) + 1)
  }
  return counts
}

/**
 * Dice similarity over character trigrams of two comparable strings.
 * @param {string} left - first comparable string.
 * @param {string} right - second comparable string.
 * @returns {number} similarity in `[0, 1]`.
 */
export function similarity(left, right) {
  if (left === right) return 1
  if (left.length < 3 || right.length < 3) return 0
  const leftGrams = trigrams(left)
  const rightGrams = trigrams(right)
  let shared = 0
  let total = 0
  for (const [gram, count] of leftGrams) {
    total += count
    const other = rightGrams.get(gram)
    if (other !== undefined) shared += Math.min(count, other)
  }
  for (const count of rightGrams.values()) total += count
  return total === 0 ? 0 : (2 * shared) / total
}

/** @typedef {object} RepetitionHit
 * @property {'exact-repeat' | 'near-duplicate' | 'sentence-loop' | 'degenerate-window'} kind detection family.
 * @property {number} unitLength length of the repeated period or window.
 * @property {number} repeats number of consecutive copies observed.
 * @property {number} chars characters covered by the repeated run.
 * @property {number} [similarity] Dice similarity for near-duplicates.
 * @property {string} sample short excerpt of the repeated unit, for logs.
 */

/** Detects degenerate repetition in one streamed channel of one model call. */
export class RepetitionDetector {
  /**
   * @param {Readonly<typeof DEFAULT_OPTIONS>} [options] normalized options.
   */
  constructor(options = DEFAULT_OPTIONS) {
    this.options = options
    /** @type {Map<string, {tail: string, pending: number, segment: string, windows: string[], streak: number}>} */
    this.states = new Map()
  }

  /**
   * Feed one delta and report a repetition the moment it becomes visible.
   * @param {'reasoning' | 'text'} channel - channel that produced the delta.
   * @param {string} text - delta text; empty deltas are ignored.
   * @returns {RepetitionHit | null} hit description, or null while healthy.
   */
  push(channel, text) {
    if (typeof text !== 'string' || text.length === 0) return null
    if (!this.options.channels.includes(channel)) return null

    let state = this.states.get(channel)
    if (state === undefined) {
      state = {
        tail: '',
        pending: 0,
        segment: '',
        windows: [],
        streak: 0,
        sentenceBuf: '',
        sentences: new Map(),
        position: 0,
        degenerateAt: 0,
        degenerateStreak: 0,
      }
      this.states.set(channel, state)
    }

    state.position += text.length
    state.tail += text
    if (state.tail.length > this.options.bufferLimit) {
      state.tail = state.tail.slice(-this.options.bufferLimit)
    }
    state.pending += text.length
    state.segment += text
    state.sentenceBuf += text

    const sentences = this.#sentenceLoop(state)
    if (sentences !== null) return sentences

    const near = this.#nearDuplicate(state)
    if (near !== null) return near

    const degenerate = this.#degenerateWindow(state)
    if (degenerate !== null) return degenerate

    if (state.pending < this.options.checkInterval) return null
    state.pending = 0
    return this.#tandemRepeat(state)
  }

  /**
   * Detect a sentence recycled inside one call.
   *
   * Rotating reworded loops — the model restating a handful of long sentences in
   * changing order, the pattern that reproduced the reported session — have no
   * fixed period and never make two adjacent windows identical, but the same
   * sentence recurs verbatim many times. A sentence repeated `sentenceRepeats`
   * times within `sentenceWindow` characters is a loop once the repeats cover
   * at least `minRepeatedChars` characters.
   * @param {{sentenceBuf: string, sentences: Map<string, number[]>, position: number}} state - channel state.
   * @returns {RepetitionHit | null} hit description.
   */
  #sentenceLoop(state) {
    const { minSentenceLength, sentenceRepeats, sentenceWindow, minRepeatedChars } = this.options
    if (state.sentenceBuf.length === 0) return null

    const boundary = /[。！？!?]+|\.[ \t]+|\n+/g
    const text = state.sentenceBuf
    let start = 0
    let match
    while ((match = boundary.exec(text)) !== null) {
      const end = match.index + match[0].length
      const raw = text.slice(start, end)
      start = end
      const sentence = raw.replace(/\s+/g, ' ').trim()
      if (sentence.length < minSentenceLength || sentence.length > 4000) continue

      const positions = state.sentences.get(sentence) ?? []
      positions.push(state.position - (text.length - end))
      if (positions.length > 64) positions.shift()
      state.sentences.set(sentence, positions)
      if (state.sentences.size > 2048) {
        const oldest = state.sentences.keys().next().value
        if (oldest !== undefined && oldest !== sentence) state.sentences.delete(oldest)
      }

      const newest = positions[positions.length - 1]
      const inWindow = positions.filter(candidate => newest - candidate <= sentenceWindow).length
      if (inWindow < sentenceRepeats) continue
      if (inWindow * sentence.length < minRepeatedChars) continue
      return {
        kind: 'sentence-loop',
        unitLength: sentence.length,
        repeats: inWindow,
        chars: inWindow * sentence.length,
        sample: sentence.slice(0, 80),
      }
    }

    state.sentenceBuf = state.sentenceBuf.slice(start)
    if (state.sentenceBuf.length > 4000) state.sentenceBuf = ''
    return null
  }

  /**
   * Detect a whole window that has collapsed into near-random-free reuse.
   *
   * Rotating loops over several reworded sentences — the pattern that reproduced
   * the reported 271K-character reasoning block — never copy one long period and
   * keep every sentence distinct enough for the sentence counter, yet across a
   * few thousand characters they recycle vocabulary so heavily that trigram
   * diversity collapses (natural prose measures 0.24 or more here; the observed
   * loop fell to 0.10–0.22) and repeated sentences reappear. The window fires
   * only after `degenerateChecks` consecutive qualifying samples, so one odd
   * stretch of code or a repeated quotation cannot stop a healthy turn.
   * @param {{tail: string, position: number, degenerateAt: number, degenerateStreak: number}} state - channel state.
   * @returns {RepetitionHit | null} hit description.
   */
  #degenerateWindow(state) {
    const { degenerateWindow, degenerateTrigram, degenerateSentence, degenerateChecks } = this.options
    if (state.tail.length < degenerateWindow) return null
    if (state.position - state.degenerateAt < 1024) return null
    state.degenerateAt = state.position

    const window = state.tail.slice(-degenerateWindow)
    const grams = new Set()
    for (let index = 0; index + 3 <= window.length; index += 1) {
      grams.add(window.slice(index, index + 3))
    }
    const trigramRatio = grams.size / Math.max(1, window.length - 2)
    const sentences = window.split(/(?<=[。！？!?;；\n])|\.[ \t]+/).map(part => part.trim()).filter(Boolean)
    const sentenceRatio = new Set(sentences).size / Math.max(1, sentences.length)

    const collapsed = trigramRatio <= 0.16
    const recycling = trigramRatio <= degenerateTrigram && sentenceRatio <= degenerateSentence
    if (!collapsed && !recycling) {
      state.degenerateStreak = 0
      return null
    }
    state.degenerateStreak += 1
    if (state.degenerateStreak < degenerateChecks) return null

    return {
      kind: 'degenerate-window',
      unitLength: 0,
      repeats: degenerateChecks,
      chars: degenerateWindow,
      sample: window.slice(-80),
    }
  }

  /**
   * Detect the tail as consecutive copies of one discovered period.
   * @param {{tail: string}} state - channel state.
   * @returns {RepetitionHit | null} hit description.
   */
  #tandemRepeat(state) {
    const { tail } = state
    const { minRepeats, minRepeatedChars, minUnit, maxUnit } = this.options
    if (tail.length < PROBE_LENGTH * 2) return null

    const probe = tail.slice(-PROBE_LENGTH)
    const before = tail.lastIndexOf(probe, tail.length - PROBE_LENGTH - 1)
    if (before < 0) return null

    const period = tail.length - PROBE_LENGTH - before
    if (period < minUnit || period > maxUnit) return null

    const needed = Math.max(minRepeats, Math.ceil(minRepeatedChars / period))
    if (tail.length < period * needed) return null

    const block = tail.slice(-period)
    let repeats = 1
    let end = tail.length - period
    while (repeats < needed && end - period >= 0 && tail.startsWith(block, end - period)) {
      repeats += 1
      end -= period
    }
    if (repeats < needed) return null

    return {
      kind: 'exact-repeat',
      unitLength: period,
      repeats,
      chars: period * repeats,
      sample: block.slice(0, 80),
    }
  }

  /**
   * Detect adjacent near-identical windows accumulated from the deltas.
   * @param {{segment: string, windows: string[], streak: number}} state - channel state.
   * @returns {RepetitionHit | null} hit description.
   */
  #nearDuplicate(state) {
    const { nearDuplicate, nearWindow, nearSimilarity, nearRepeats } = this.options
    if (!nearDuplicate) return null

    while (state.segment.length >= nearWindow) {
      const window = state.segment.slice(0, nearWindow)
      state.segment = state.segment.slice(nearWindow)
      state.windows.push(window)
      if (state.windows.length > nearRepeats + 1) state.windows.shift()
      if (state.windows.length < 2) continue

      const previous = state.windows[state.windows.length - 2]
      const score = similarity(comparable(previous), comparable(window))
      if (score < nearSimilarity) {
        state.streak = 0
        continue
      }
      state.streak += 1
      if (state.streak >= nearRepeats) {
        return {
          kind: 'near-duplicate',
          unitLength: nearWindow,
          repeats: state.streak + 1,
          chars: nearWindow * (state.streak + 1),
          similarity: score,
          sample: window.slice(0, 80),
        }
      }
    }
    return null
  }
}