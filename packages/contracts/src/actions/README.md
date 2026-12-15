# 主 Agent 工具合同 v2

对应《P1.4 主 Agent 循环》§11.4–11.5。主循环消费原生工具调用，正文没有执行权。注册表保存版本，模型只填函数参数。存档按版本解码，旧版的 `v:1`、点号名、`preview` 和 `finish` 不能发给新目录。差异由 `answer` 和程序差异卡展示。

## 从一帧到一次校验

1. `@prism/tools/registry` 用 `visibleTools` 按本次角色、模式和允许清单筛目录。服务端先取角色、模式、实时授权、预算的交集，冻结调用代号表。目录项可记录本地或 MCP 来源，MCP 目前只做只读路由声明。
2. `@prism/model` 从包根导出 `ModelRequest`、`ModelMessage`、`ToolSpec`、`ModelEvent`、`ModelEventStream`、`ModelReceipt` 和 `createModel`。每个运行单独创建实例。接入方把供应商帧映成从 0 连续编号的 `Frame`，原生调用按索引交错拼接，名字和 ID 首次给出后保持稳定。适配器只检查传输，不解析 `argsJson`。单次片段总量与推理文本各限 1 MiB，和业务的输入、动作上限分开。
3. `text_delta / tool_call_delta` 是内部事件。对话只增量提取 `answer.text`，先验完前置动作、引用和当前权限。参数要求 `cites` 在 `text` 前，若返回顺序不符就缓冲。`ask_user` 必须等整批校验通过，首帧也不能漏出已知问题。不得把工具 JSON 或推理发到前端。
4. 收集完整 `tool_call`，先记 `usage` 再处理 `done`。用量嵌在 `usage` 内，按未命中、命中、输出三项交预算模块计价。若供应商给出请求号，在首份用量到达时或之前将它放在 `Frame.providerRequestId`，不以工具调用号代替。无回执保留待核，重复同值只交一次，矛盾回执报错并交上层冻结。只有传输完整且结束原因符合预期才交业务校验。取消与超时要继续消费到异常，不能主动断开迭代器丢弃已收到的账单。供应商实现须响应传入的 `AbortSignal`，迟到回执按原尝试号对账。
5. 主循环的 `checkActions` 调 `@prism/contracts/actions/deepseek` 的 `decodeCalls(calls, mode)`，再在副本上做语义和权限检查。按调用 ID 交回结果或纠错原因。传输失败、参数错误、引用歧义或越权均不能写半批。只有附带动作时还要判断是否有进展，空回复不能空转。一次最多 4 个调用，每个 `propose` 1–8 项，读取也计数。
6. `reasoning_content` 只经进程内函数按工具回执 ID 续传。运行结束、权限缩减时调用 `discardReasoning()`，重启创建新实例。禁止把原始帧、思考内容或未过滤参数写入日志、明文断点或页面。

## 一次调用的用量

下面是一条带供应商请求号的事件。没有请求号就省略该字段。模型不传费用。每次生成单独收集请求号，同次生成内的请求号冲突会中断流，已交出的回执不重发。跨尝试去重和待核由账本处理。

```json
{"type":"usage","usage":{"inputMissTokens":10,"inputHitTokens":3,"outputTokens":5},"providerRequestId":"req-42"}
```

## 参数层的区别

[DeepSeek 严格模式](https://api-docs.deepseek.com/zh-cn/guides/tool_calls/)要求所有对象闭合且字段齐全。下表是本项目的编码选择。领域层 `@prism/contracts/actions` 仍可单独验证。供应商不接收数量和去重约束，本地再查。线上多工具、分支支持及实际顺序仍待联调。

| 名称 | 严格模式参数与领域差异 | 生效边界 |
| --- | --- | --- |
| `answer` | `cites, text, next`。`next: []` 还原为省略 | 对话结束，按钮仅显示 |
| `ask_user` | `question, why, fills, options, multi`。0–4 个选项 | 对话结束、任务暂停。本次可问的前三项、问句匹配和互斥选择由核心或用户命令核验 |
| `request_permission` | `request` 包住 `purpose, reason` 和唯一同类载荷 `search / task / memory / history` | 对话结束、任务暂停。授权来自用户命令 |
| `propose` | `ops` 内 11 种操作。理由的 `route`、条件的 `from`、要点的 `about` 分别用有或无该字段的两个闭合分支 | 两种模式附带。低风险逐字摘录可撤销，结构、推断、冲突、理由归属需确认 |
| `plan` | `steps` 和 `change`。`kind=initial` 无原因，`kind=revision` 必带 `change_reason` | 仅任务附带。对照原计划和回执，防止假称初版或已完成 |
| `report` | `summary, findings, open_questions`。`verified` 至少一个引用 | 任务结束，仍需逐项验据 |
| `delegate` | `expert=research, goal, inputs` 只给本次材料代号 | 两种模式附带，P1.5 前由允许清单关闭。专家只读，不能再委派 |

例子采用两次原生调用的参数，模型不输出外层数组。先记要点，再提问。

```json
{"ops":[{"op":"add_note","text":"周日不能访谈","from":{"ref":"m3","quote":"周日不能访谈"}}]}
```

```json
{"question":"周六能安排多少时间？","why":"判断访谈是否可行","fills":"g2","options":[],"multi":false}
```

`ToolScope` 只持许可及版本化代号，全文由绑定当前主体、事项、题目版本和用途的 `ScopedReader` 读取。`read_source` 收 `{ref}`，`locate_quote` 收 `{ref,quote}`。账本的 `from/basis` 必须来自当次用户消息。`freezeRefs` 固定映射，`requireAction / requireRead` 派发前和读取后重验。写入或使用迟到的委派结果前，主循环要用原冻结表和最新范围重新核验。

只接受精确连续原文，零处为 `quote_not_found`，包括重叠在内多处为 `quote_ambiguous`。请补更长原句，纠错机会耗尽则请用户选中，不能自动入账。唯一命中后由程序计算 UTF-16 左闭右开偏移，落库 `{id,version,start,end,quote}`。

## 离线验证

在根目录运行 `npm run test:p1:contracts` 和 `npm run build:p1`。完整 `npm run test:p1` 先跑 API 再跑三个包。`@prism/model/fake` 的 `fakeModel([{ events }, { events }])` 每段对应一次调用，耗尽抛 `script_exhausted`。`eval/fixtures/v1/cases.json` 与《05》§2.1 逐项等值，`blocked` 只供评分。
