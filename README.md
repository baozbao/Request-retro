# Request-retro

[![Claude Code Plugin](https://img.shields.io/badge/Claude%20Code-plugin-6B4EFF)](https://docs.anthropic.com/en/docs/claude-code)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933)](https://nodejs.org/)

一个面向中文用户的 Claude Code 请求复盘插件。它通过生命周期 Hook 自动记录每个请求使用过的 Tool、Agent、Skill 和 Hook，并生成机器可读事件、聚合状态以及人类可读的 Markdown 复盘。

> Request-retro 只记录经过脱敏的可观察元数据，不记录或重建隐藏思维链，也不会把推测描述成模型的私有推理。

## 功能

- 按 Claude Code `session_id` 分目录记录请求。
- 保存追加式 `events.jsonl`、聚合式 `state.json` 和人类可读 `retrospective.md`。
- 每一次工具调用独立记录开始、结束、状态、输入摘要、结果摘要和调用目的摘要。
- 区分成功、失败、中断、权限拒绝和未完成调用。
- 同时展示两种工具时间：
  - **工具调用时长**：完成 Hook 报告的 `duration_ms`。
  - **工具窗口耗时时长**：从 `PreToolUse` 到完成事件或请求收口的完整经过时间。
- 请求级合并并行工具窗口，并计算非工具窗口时长。
- 按具体 Skill 名称分别统计，例如 `Skill：frontend-design:frontend-design`。
- 提供上一条请求/当前会话、完整/极简四种总结命令。
- 对 Token、密码、Cookie、Authorization、API Key、私钥和 IP 类值进行脱敏。
- 仅依赖 Node.js 内置模块，无运行时第三方依赖。

## 环境要求

- [Claude Code](https://docs.anthropic.com/en/docs/claude-code)
- Node.js 18 或更高版本
- Windows、macOS 或 Linux

## 快速开始

克隆仓库：

```sh
git clone https://github.com/baozbao/Request-retro.git
cd Request-retro
```

从插件目录启动 Claude Code：

```sh
claude --plugin-dir .
```

如果 Claude Code 已经在运行，可在用该插件目录启动的会话中使用 `/reload-plugins` 重新加载插件。

完成一个真实请求后，可以执行：

```text
/request-retrospective-short
```

## 命令

| 命令 | 范围 | 粒度 |
|---|---|---|
| `/request-retrospective-short` | 当前会话上一条已完成请求 | 极简 |
| `/request-retrospective-session-short` | 当前会话全部已完成请求 | 极简 |
| `/request-retrospective-summary` | 当前会话上一条已完成请求 | 完整 |
| `/request-retrospective-session-summary` | 当前会话全部已完成请求 | 完整 |
| `/request-retrospective-status` | 当前会话日志位置和文件说明 | 状态 |

完整命令包含逐次调用时间线；极简命令保留请求时间构成、分类统计、主要用途和重复调用说明。

## 日志目录

默认日志根目录：

```text
~/.claude/request-retrospective/
```

每个 Claude Code 会话使用独立目录：

```text
~/.claude/request-retrospective/{session-id}/
├── events.jsonl
├── state.json
└── retrospective.md
```

可以通过环境变量覆盖日志根目录：

```sh
CLAUDE_RETROSPECTIVE_DIR=/custom/path claude --plugin-dir .
```

### `events.jsonl`

追加写入的 Hook 事件流，记录事件时间、请求 ID、工具名称、状态、双时间字段、脱敏摘要和 payload 字段结构。

### `state.json`

按会话和请求聚合的状态，供总结命令确定性地计算分类统计和时间窗口。

### `retrospective.md`

请求结束时自动追加的人类可读完整复盘。

## 时间口径

### 请求总耗时

从 `UserPromptSubmit` 到 `Stop`、`SessionEnd`，或由下一条用户请求触发的自动收口。

### 工具调用时长

取完成 Hook 上报的 `duration_ms`。它更接近底层工具报告的执行时间。Hook 未提供时显示“未知”，不会用窗口时间代替。

### 工具窗口耗时时长

从 `PreToolUse` 到以下任一事件的完整经过时间：

- `PostToolUse`
- `PostToolUseFailure`
- `PermissionDenied`
- 请求收口（仅有 `PreToolUse` 时）

这个值反映用户直观看到的一次调用从开始到结束占用了多久。它可能包含权限等待、排队、调度、Hook/宿主开销和结果传输，插件不会在没有证据时进一步猜测归因。

### 非工具窗口时长

请求总耗时减去合并并行重叠后的工具窗口。它可能包含响应生成、编排、工具间切换和 Hook 未覆盖的等待，不能直接称为“思考时间”。

## 具体 Skill 展示

插件不会把不同 Skill 全部合并为一个 `Skill` 类别。它会从可见的 `tool_input.skill` 提取具体名称：

```text
Skill：superpowers:brainstorming
Skill：frontend-design:frontend-design
```

同一种 Skill 的多次调用会合并统计，不同 Skill 会分别展示。调用目的还会结合可见的 `args` 给出任务摘要，但不会声称这是隐藏思维链。

## 捕获的 Hook

- `UserPromptSubmit`
- `PreToolUse`
- `PostToolUse`
- `PostToolUseFailure`
- `PermissionDenied`
- `Stop`
- `SubagentStop`
- `SessionEnd`

## 隐私与安全边界

插件不会保存：

- 隐藏思维链、内部草稿或推理 Token
- 原始完整用户 Prompt
- 原始完整工具输入
- 原始完整工具输出
- 明文 Token、密码、Cookie、Authorization、API Key 或私钥

插件会保存经过截断和脱敏的摘要，因此日志仍然可能包含项目名称、文件路径和工作行为。不要把真实日志提交到 Git，也不要未经审查对外分享。

## 仓库结构

```text
Request-retro/
├── .claude-plugin/plugin.json
├── hooks/
│   ├── hooks.json
│   └── recorder.mjs
├── scripts/summary.mjs
├── commands/*.md
├── skills/request-retrospective/SKILL.md
└── tests/smoke.mjs
```

## 开发与验证

安装开发依赖不是必需的；测试同样只使用 Node.js 内置模块。

```sh
npm test
npm run validate
```

也可以分别运行：

```sh
node --check hooks/recorder.mjs
node --check scripts/summary.mjs
node tests/smoke.mjs
claude plugin validate .
```

测试只会在操作系统临时目录中创建虚构会话数据，并在结束后自动清理。

## 故障排查

### 命令没有出现

确认 Claude Code 是通过插件目录启动的：

```sh
claude --plugin-dir /absolute/path/to/Request-retro
```

然后尝试 `/reload-plugins`，或重启 Claude Code。

### 没有生成日志

检查：

- `node` 是否在 `PATH` 中。
- `hooks/hooks.json` 是否通过插件验证。
- `~/.claude/request-retrospective/` 是否可写。
- 是否设置了 `CLAUDE_RETROSPECTIVE_DIR`。

### 工具调用时长远小于窗口耗时

这是两种不同的时间语义。窗口差额可能来自等待或宿主调度，当前 Hook 无法继续精确拆分。

## 已知限制

- Hook 不是完整 transcript，未启用插件之前的事件无法补录。
- 调用目的来自可见工具名、参数摘要和 Hook 元数据，而不是模型私有推理。
- 工具分类窗口累计是各次调用窗口之和；并行调用可能让它大于请求墙钟时间。
- 旧记录可通过时间戳兼容计算，但缺失的原始 Hook 字段无法恢复。

## License

[MIT](LICENSE) © 2026 Baozbao
