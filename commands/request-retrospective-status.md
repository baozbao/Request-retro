---
description: 查看 request-retrospective 插件的安装位置、当前会话日志目录，以及 events.jsonl、state.json、retrospective.md 的用途。用户询问复盘日志在哪里、插件是否工作或怎样查看原始记录时使用。
allowed-tools: ["Read", "Glob", "PowerShell"]
---

# 请求复盘状态

向用户说明以下路径：

- 插件根目录：`${CLAUDE_PLUGIN_ROOT}`
- 日志根目录：`~/.claude/request-retrospective/`
- 当前会话目录：`~/.claude/request-retrospective/${CLAUDE_SESSION_ID}/`
- 原始事件流：`~/.claude/request-retrospective/${CLAUDE_SESSION_ID}/events.jsonl`
- 聚合状态：`~/.claude/request-retrospective/${CLAUDE_SESSION_ID}/state.json`
- 人类可读复盘：`~/.claude/request-retrospective/${CLAUDE_SESSION_ID}/retrospective.md`

说明三类文件的职责：

- `events.jsonl`：追加写入的机器可读 Hook 事件流，是可观察事实来源。
- `state.json`：按当前会话和请求聚合后的状态，用于生成命令输出。
- `retrospective.md`：每个请求结束时生成的完整 Markdown 复盘。

如果用户要求查看原始事件，优先读取当前会话的 `events.jsonl` 并进行安全摘要，不要直接倾倒可能包含敏感信息的全部内容。
