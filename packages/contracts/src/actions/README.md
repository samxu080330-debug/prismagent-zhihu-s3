# 主 Agent 动作 v1 评审稿

请 zly 和 Claude 一起核对七个动作的参数、首版调研的输入和流结束规则。P1.4 可以按 `index.ts` 的 `Action` 区分分支，P1.5 另行定义执行器和专家返回协议。

模型每次只返回一个封闭对象 `{ v: 1, name, args }`。调用者用 `parseAction` 做结构校验，再由服务端用当前的 `Scope` 调用 `requireAction`。模型无权指定用户、事项、权限、用量或任务编号。用户命令不注册到模型目录。

| name | args | 可做的事 |
| --- | --- | --- |
| ask_user | question | 提出一个问题 |
| answer | text | 给出回答 |
| preview | text | 展示预览 |
| propose | claim, source | 提出一条有原文依据的候选 |
| request_permission | purpose, platform, query, readOriginal | 请求用户决定是否允许在知乎或全网读取，首版不执行外部查询 |
| delegate | expert, goal, inputs | 提出调研子目标和需要的材料，仅接受 research |
| finish | summary | 结束本轮 |

`inputs` 为非空且去重的 `{ id, version }` 列表。`source` 还要带 `start, end, quote`，用 UTF-16 左闭右开区间核对原文。应用先按用户、事项、题目、用途和授权选出可读版本，分别在派发前和使用结果前重新取范围。只读目录只收 `source.read_selected` 和 `quote.locate`。当前全部调用均为本地校验，无网络和写入权限。

```json
{"v":1,"name":"delegate","args":{"expert":"research","goal":"核对访谈人数","inputs":[{"id":"note9","version":3}]}}
```

`packages/model/src/fake` 暴露 `fakeModel({ chunks, usage, intervalMs })`。向 `generate({ scope, timeoutMs }, signal)` 传入每轮范围、剩余毫秒数和取消信号。每次回放都从头开始，`delta` 只供测试观察，不能展示给用户或落账。唯一的 `result` 才包含校验后的动作和模拟用量。取消和超时分别抛出 `AbortError` 和 `TimeoutError`，不生成结果。真实支出不从模型声明中读取。

在仓库根目录运行 `npm run test:p1:contracts`。P1.1 的 `npm run test:p1` 也会发现这组用例。题集 v1 逐项对照《05 旧版复现实录》§2.1，包含原话和旧口径的 blocked 标注。标注仅供计分。
