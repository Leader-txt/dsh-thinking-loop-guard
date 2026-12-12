# dsh-thinking-loop-guard

模型思考（reasoning / 思维链）开始原地打转时，**停止这一次思考，但让模型继续执行**：插件会立刻截断当前这次模型调用，同时向模型注入一条提示：

> 系统提示：检测到你上一步的思考内容出现了重复（同一句话反复出现）。请立即停止重复思考，直接基于已有信息继续执行任务，不要复述之前的推理。

模型收到这条提示后继续干活，本轮对话不会失败；已生成的思考和随后的输出仍然保留在会话里。

## 工作原理

插件包住 `llm/stream` 瀑布，逐块检查思维链增量（默认只看 `reasoning-delta`，可按配置加上 `text-delta`）。任一信号命中时：

1. 通过 `agent.inject(...)` 把上面那条提示排进该 Agent 的 next-step 收件箱（模型角色的下一条消息会看到它）；
2. 向下游发出一个普通的 `finish`（`reason: { kind: 'stop' }`）结束本次模型调用，不再转发命中点之后的任何块，并关闭上游适配器的迭代器；
3. Agent 循环发现收件箱里还有 next-step 消息，于是不结束本轮，而是带着那条提示继续下一步；模型据此停止复述、继续执行。

不会把本轮标记为失败、不会否决重试、也不会在对话里插入错误提示。为避免"截断 → 又打转 → 再截断"的乒乓，每个 Agent 在每个对话窗口内最多提醒 `maxNudges`（默认 3）次；额度用完后仍会继续截断，但不再注入提醒——本轮以已生成的内容正常结束，不会无限打转；用户发来新消息后额度重置。若拿不到可通知的 Agent 或注入失败，插件只记一条 `warn` 日志，绝不截断它通知不到的流。

检测信号（任一命中即截止）：

- **完全重复（tandem repeat）**：取尾部 24 个字符作为探针，找到它上一次出现的位置得到周期 `p`，再验证尾部确实由至少 `minRepeats` 个相同的 `p` 字符块组成，且总长度不少于 `minRepeatedChars`。能识别"再想想。再想想。再想想。…"这类从任意位置开始的循环，不依赖固定的片段长度。
- **近似重复（near-duplicate）**：把文本按 `nearWindow`（默认 240 字）切窗，比较相邻两个窗口的字符三元组 Dice 相似度；连续 `nearRepeats` 对窗口相似度都超过 `nearSimilarity`（默认 0.94）即判定为循环。用来兜住"换个说法""只改了一个数字"的重复。
- **句子循环（sentence-loop）**：同一句（≥ `minSentenceLength` 字）在最近 `sentenceWindow`（默认 4000 字）内出现 `sentenceRepeats`（默认 5）次，且这些重复覆盖至少 `minRepeatedChars` 字符即判定为循环。判定只统计窗口内的出现次数：模型在长分析里习惯性重复口头禅（例如 "Actually — let me reconsider."）、但每次都推进新内容时不会被判为循环。用来抓"几段固定句子轮换顺序、逐字重述"的原地打转：这类循环没有固定周期（完全重复抓不到），相邻窗口相似度也只有 0.7–0.88（近似重复抓不到），但每句话会被原样复读上百次。
- **退化窗口（degenerate-window）**：每 1024 字对最近 `degenerateWindow`（默认 3000 字）做一次体检：字符三元组多样性（去重三元组数 / 总三元组数）跌破 0.16，或同时满足三元组 ≤ `degenerateTrigram`、句子去重率 ≤ `degenerateSentence`，连续 `degenerateChecks`（默认 2）次命中即判定为循环。用来兜住"把七八种改写变体轮着说"的循环：句子各不相同、没有固定周期、相邻窗口也不够相似，但用词在长窗口里高度复用。健康推理实测三元组多样性 ≥ 0.21，阈值留有余量。

## 配置

在 profile 的 `cordis.yml` 中该插件行下配置（全部可选）：

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `channels` | `["reasoning"]` | 检查哪些通道，可含 `reasoning`、`text`。默认只看思考；答案通道偶尔出现格式化重复，默认不检查。 |
| `minRepeats` | `3` | 至少连续重复几份才算循环。 |
| `minRepeatedChars` | `240` | 重复内容至少覆盖多少字符，避免短句技巧误伤。 |
| `minUnit` | `6` | 可识别的周期下限（字符），太短的多为标点/编号模式。 |
| `maxUnit` | `400` | 可识别的周期上限（字符）。 |
| `nearDuplicate` | `true` | 是否启用近似重复窗口。 |
| `nearWindow` | `240` | 近似重复的窗口长度。 |
| `nearSimilarity` | `0.94` | 近似重复的相似度阈值（0–1）。 |
| `nearRepeats` | `2` | 相邻窗口至少连续多少对相似才算循环。 |
| `minSentenceLength` | `24` | 句子循环检测的最小句长（字符）。 |
| `sentenceRepeats` | `5` | 同一句至少重复几次才算循环。 |
| `sentenceWindow` | `2000` | 句子重复必须落在最近多少字符之内。 |
| `degenerateWindow` | `3000` | 退化窗口体检的窗口长度。 |
| `degenerateTrigram` | `0.26` | 三元组多样性低于此值（且句子去重率低）视为退化。 |
| `degenerateSentence` | `0.82` | 句子去重率低于此值视为退化。 |
| `degenerateChecks` | `2` | 连续几次体检命中才判定为循环。 |
| `bufferLimit` | `8192` | 检测器保留的尾部字符上限。 |
| `checkInterval` | `24` | 每积累多少字符做一次完全重复检查。 |
| `message` | 见上文 | 注入给模型的提示文本。 |
| `maxNudges` | `3` | 每个对话窗口内最多"截断 + 注入提醒"几次；额度用完后仍截断、但不再提醒。用户发新消息后重置。 |
| `log` | `true` | 是否写 host 日志。 |

示例（更激进，同时拦截答案通道、每次窗口只提醒一次）：

```yaml
- id: dsh-thinking-loop-guard
  name: dsh-thinking-loop-guard
  config:
    channels: [reasoning, text]
    minUnit: 4
    nearRepeats: 1
    maxNudges: 1
```

## 安装

本包是标准的 DSH bundle（`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`）。三种安装方式：

**从 GitHub 安装（推荐）**：在 DSH 的插件管理里把它作为 `install_bundle` 的 spec 传入，或用 pnpm 直接安装：

```bash
pnpm add git+https://github.com/Leader-txt/dsh-thinking-loop-guard.git#v0.2.5
```

也可以下载 [Releases](https://github.com/Leader-txt/dsh-thinking-loop-guard/releases) 里的源码包，然后在插件管理里安装解压后的本地目录。

**本地目录安装**：在 profile 设置页的插件管理里安装本地目录即可：

```bash
# 开发时直接测试
npm test
```

该插件是 host 半部分：首次安装需要重启一次 DSH 让它进入 bundle 组合；之后的配置修改保存即热加载，下一条消息生效。

图标为 `icon.svg`（36×36、`currentColor` 描边、随明暗主题变色），中文/英文说明放在 `locale/zh.json` 与 `locale/en.json`。

## 文件结构

```text
dsh-thinking-loop-guard/
  package.json       bundle 元数据与入口
  cordis.patch.yml   bundle patch：插入插件行
  lib/
    index.js         llm/stream 守卫 + 下一轮提示注入
    detector.js      纯函数检测器（可独立复用）
  test/              node:test 单元测试（29 个用例）
  locale/            en.json / zh.json
```
