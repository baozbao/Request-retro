---
description: 按时间顺序输出当前 Claude Code 会话内所有已完成请求的完整复盘，包含每条请求的双时间工具汇总和逐次调用时间线。
allowed-tools: ["PowerShell", "Bash"]
---

# 当前会话完整复盘

按时间顺序输出当前 Claude Code 会话内，所有已完成且不是复盘命令的真实请求完整摘要。

运行插件内置脚本，显式传入当前会话 ID，并选择全部请求：

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/summary.mjs" --conversation="${CLAUDE_SESSION_ID}" --all
```

直接向用户展示脚本输出。脚本会排除：

- 当前正在执行的请求。
- `request-unknown`。
- 只有 resume/SessionEnd 的空记录。
- 所有 request-retrospective 复盘命令自身。

每条请求的输出内容包括：

- 用户请求摘要。
- 请求开始时间、结束时间和请求总耗时。
- 工具调用时长合计、合并重叠后的工具窗口耗时时长和非工具窗口时长。
- 工具、Agent、Skill 调用分类汇总，每类同时展示两种时间的累计、平均和最长一次。
- 每次调用的序号、名称、开始/结束时间、工具调用时长、工具窗口耗时时长、状态、调用目的、输入摘要和结果摘要。

调用目的来自可见 Hook 元数据的归纳，不是隐藏思维链，不得将其描述为模型的私有推理。
