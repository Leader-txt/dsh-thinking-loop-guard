# dsh-thinking-loop-guard v0.2.4

## 亮点

- 模型思考打转时，**停止本次思考、保留本轮对话**：截断当前模型调用，并把"思考重复了，请继续执行"的提示注入下一步，模型接着干活。
- 不误伤正常推理：句子循环只统计最近 2000 字窗口内的出现次数，修复"反复出现的口头禅被误判为死循环"的问题（对应 session-b5230272 的误切）。
- 三道检测：完全重复（tandem repeat）、近似重复窗口、句子循环，另加退化窗口（多种改写变体轮换）兜底。
- 每个 Agent 每个对话窗口最多提醒 3 次，用户发新消息后额度重置。

## 安装

```bash
pnpm add git+https://github.com/Leader-txt/dsh-thinking-loop-guard.git#v0.2.4
```

DSH 插件管理里把 `git+https://github.com/Leader-txt/dsh-thinking-loop-guard.git#v0.2.4` 作为 install spec 传入；或下载本 Release 的源码包，安装解压后的本地目录。Host 插件首次安装需重启一次 DSH。

## 验收

- 34 项测试通过（`node --test 'test/*.test.js'`），覆盖真实循环文本、自然推理与误报回归样例。
- 真实循环样例在约 10.2K 字处被切断并注入提示；误报样例（17093 字）与自然推理全程放行。
