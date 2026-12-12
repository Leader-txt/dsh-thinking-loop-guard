# dsh-thinking-loop-guard

Stops the looped thinking, not the work: when a model's reasoning starts going in circles the plugin cuts that one model call and injects a notice into the model's next step:

> System notice: your previous thinking repeated itself (the same sentences kept coming back). Stop re-deriving, keep going with the information you already have, and do not restate earlier reasoning.

The model continues from that point, the turn does not fail, and the reasoning produced so far stays in the session.

## How it works

The plugin wraps the `llm/stream` waterfall and inspects reasoning deltas chunk by chunk (plus answer text when configured). On a hit it:

1. queues the notice through `agent.inject(...)` on that agent's next-step inbox, so the model sees it as the next message of the same turn;
2. ends this model call with an ordinary `finish` chunk (`reason: { kind: 'stop' }`), forwards nothing after the hit, and closes the adapter iterator;
3. lets the agent loop continue: the loop sees pending next-step inbox input and runs the next step with the notice, instead of dropping the queued work when the turn would otherwise have ended.

Nothing is marked as failed, no retry is vetoed, and no error is shown in the chat. To avoid a cut → loop → cut ping-pong, each agent gets at most `maxNudges` (default 3) notices per conversation window, reset by the next real user message. When the plugin cannot find a notifiable agent, or the budget is spent, or injection fails, it only logs one `warn` line and never cuts a stream the model cannot be told about.

Signals (any hit cuts the call):

- **Tandem repeat** — a 24-character suffix probe finds its previous occurrence, yielding a period `p`; the tail is then verified to consist of at least `minRepeats` identical consecutive `p`-blocks covering at least `minRepeatedChars` characters. Catches loops that start anywhere, independent of any fixed unit size.
- **Near-duplicate** — the stream is cut into `nearWindow` (240) character windows; character-trigram Dice similarity above `nearSimilarity` (0.94) for `nearRepeats` consecutive window pairs means a loop. Catches paraphrased loops and loops that only change a number.
- **Sentence loop** — one sentence (at least `minSentenceLength` characters) occurring `sentenceRepeats` (default 5) times within the last `sentenceWindow` (default 4000) characters, covering at least `minRepeatedChars` characters. Only occurrences inside the window are counted, so a habitual phrase tic that recurs across a long, still-advancing analysis is not treated as a loop. Catches the rotation loop: a handful of fixed sentences re-emitted verbatim in shifting order. That pattern has no fixed period (tandem misses it) and adjacent windows only reach 0.7–0.88 similarity (near-duplicate misses it), while each sentence is replayed hundreds of times.
- **Degenerate window** — every 1024 characters a 3000-character sample is sampled: trigram diversity (distinct trigrams / total) below 0.16, or trigram diversity below `degenerateTrigram` together with sentence-distinctness below `degenerateSentence`, for `degenerateChecks` consecutive samples, means a loop. Catches loops that rotate seven or eight rewording variants: every sentence differs, there is no fixed period, adjacent windows are not similar enough, yet the window recycles wording. Healthy reasoning measured 0.21 or more trigram diversity, leaving headroom above the threshold.

## Configuration

Rows in the profile's `cordis.yml` accept (all optional):

| Key | Default | Meaning |
| --- | --- | --- |
| `channels` | `["reasoning"]` | Channels to inspect: `reasoning`, `text`. |
| `minRepeats` | `3` | Minimum number of consecutive copies. |
| `minRepeatedChars` | `240` | Minimum characters covered by the repeat. |
| `minUnit` | `6` | Minimum detectable period in characters. |
| `maxUnit` | `400` | Maximum detectable period in characters. |
| `nearDuplicate` | `true` | Enable near-duplicate windows. |
| `nearWindow` | `240` | Window length for near-duplicates. |
| `nearSimilarity` | `0.94` | Similarity threshold (0–1). |
| `nearRepeats` | `2` | Consecutive similar window pairs required. |
| `minSentenceLength` | `24` | Minimum sentence length for sentence-loop detection. |
| `sentenceRepeats` | `5` | How often one sentence must recur to count as a loop. |
| `sentenceWindow` | `2000` | The repeats must fall within this many recent characters. |
| `degenerateWindow` | `3000` | Window length for the degeneracy sample. |
| `degenerateTrigram` | `0.26` | Trigram diversity below this (with low sentence-distinctness) counts as degenerate. |
| `degenerateSentence` | `0.82` | Sentence-distinctness below this counts as degenerate. |
| `degenerateChecks` | `2` | Consecutive qualifying samples before the loop is reported. |
| `bufferLimit` | `8192` | Retained tail characters. |
| `checkInterval` | `24` | Characters between tandem checks. |
| `message` | see above | Notice injected for the model. |
| `maxNudges` | `3` | Cuts-with-notice allowed per conversation window; reset by a new user message. |
| `log` | `true` | Write host log lines. |

```yaml
- id: dsh-thinking-loop-guard
  name: dsh-thinking-loop-guard
  config:
    channels: [reasoning, text]
    minUnit: 4
    nearRepeats: 1
    maxNudges: 1
```

## Install

A standard DSH bundle (`package.json` → `dsh.bundle.patch` → `cordis.patch.yml`).

**From GitHub (recommended)** — pass it as the `install_bundle` spec, or install with pnpm:

```bash
pnpm add git+https://github.com/Leader-txt/dsh-thinking-loop-guard.git#v0.2.5
```

You can also download the source archive from [Releases](https://github.com/Leader-txt/dsh-thinking-loop-guard/releases) and install the extracted local directory from the plugin manager.

**From a local directory** — install the local directory from the profile's plugin manager, or run the bundled tests with `npm test`. It is a host-side plugin: the first install needs one DSH restart so the bundle joins the composition; later config edits hot-reload on save and apply to the next message.

Icon: `icon.svg` (36×36, `currentColor` strokes, follows the theme). Locale metadata: `locale/en.json`, `locale/zh.json`.
