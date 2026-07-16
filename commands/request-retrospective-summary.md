---
description: 输出当前 Claude Code 会话中上一条已完成请求的完整复盘，包括每次工具调用时长、工具窗口耗时时长、状态、调用目的、输入摘要、结果摘要和分类汇总。
allowed-tools: ["PowerShell", "Bash"]
---

# 上次请求完整复盘

输出当前 Claude Code 会话中，上一条已完成且不是复盘命令的真实请求完整摘要。

运行插件内置脚本，并显式传入当前会话 ID：

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/summary.mjs" --conversation="${CLAUDE_SESSION_ID}"
```

直接向用户展示脚本输出。脚本会排除：

- 当前正在执行的请求。
- `request-unknown`。
- 只有 resume/SessionEnd 的空记录。
- 所有 request-retrospective 复盘命令自身。

输出内容包括：

- 上一条用户请求摘要。
- 请求开始时间、结束时间和请求总耗时。
- 工具调用时长合计、合并重叠后的工具窗口耗时时长和非工具窗口时长。
- 工具、Agent、Skill 调用分类汇总，每类同时展示两种时间的累计、平均和最长一次。
- 每次调用的序号、名称、开始/结束时间、工具调用时长、工具窗口耗时时长、状态、调用目的、输入摘要和结果摘要。

调用目的来自可见 Hook 元数据的归纳，不是隐藏思维链，不得将其描述为模型的私有推理。
