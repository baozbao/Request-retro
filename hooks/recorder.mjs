#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const input = await readStdinJson();
const now = new Date();
const home = os.homedir();
const defaultBaseDir = path.join(home, '.claude', 'request-retrospective');
const baseLogDir = process.env.CLAUDE_RETROSPECTIVE_DIR || defaultBaseDir;
const sessionId = String(input.session_id || 'unknown-session');
const conversationId = safeId(sessionId);
const logDir = path.join(baseLogDir, conversationId);
const eventsPath = path.join(logDir, 'events.jsonl');
const statePath = path.join(logDir, 'state.json');
const markdownPath = path.join(logDir, 'retrospective.md');

await fs.promises.mkdir(logDir, { recursive: true });

const releaseLock = await acquireFileLock(path.join(logDir, '.recorder.lock'));
try {
const state = await readJsonFile(statePath, { sessions: {} });
const eventName = String(input.hook_event_name || 'Unknown');
const session = state.sessions[sessionId] || {
  activeRequestId: null,
  requestCounter: 0,
  pendingTools: {},
  requests: {}
};

if (eventName === 'UserPromptSubmit') {
  await finalizeActiveRequestIfNeeded(session, now, markdownPath);
  session.requestCounter = Number(session.requestCounter || 0) + 1;
  const requestId = `request-${String(session.requestCounter).padStart(4, '0')}`;
  session.activeRequestId = requestId;
  session.pendingTools = {};
  session.requests[requestId] = createRequest(requestId, sessionId, now, input, summarizeUserPrompt(promptValue(input)));
}

let requestId = session.activeRequestId;
let request = requestId ? session.requests[requestId] : null;

if (!request && isToolLifecycleEvent(eventName)) {
  session.requestCounter = Number(session.requestCounter || 0) + 1;
  requestId = `request-${String(session.requestCounter).padStart(4, '0')}`;
  session.activeRequestId = requestId;
  session.pendingTools = {};
  request = createRequest(requestId, sessionId, now, input, '');
  request.notes.push(`由于未收到 UserPromptSubmit 事件，已根据 ${eventName} 创建请求状态。`);
  session.requests[requestId] = request;
}

const event = buildEvent(input, requestId || null, now.toISOString(), session);
await appendJsonLine(eventsPath, event);

if (request) {
  if (eventName === 'PreToolUse') {
    const key = toolKey(input);
    session.pendingTools[key] = {
      toolUseId: input.tool_use_id || null,
      startedAt: now.toISOString(),
      toolName: input.tool_name || 'unknown-tool',
      inputSummary: summarizeToolInput(input.tool_name, input.tool_input),
      rationaleSummary: inferToolRationale(input.tool_name, input.tool_input)
    };
  }

  if (eventName === 'PostToolUse') {
    completeToolCall(request, session, input, now, 'success');
  }

  if (eventName === 'PostToolUseFailure') {
    completeToolCall(request, session, input, now, input.is_interrupt ? 'interrupted' : 'failed');
  }

  if (eventName === 'PermissionDenied') {
    completeToolCall(request, session, input, now, 'denied');
  }

  request.hookEvents.push({
    eventName,
    at: now.toISOString(),
    toolName: input.tool_name || undefined,
    toolUseId: input.tool_use_id || undefined,
    reason: input.reason || undefined
  });

  if (eventName === 'Stop' || eventName === 'SessionEnd') {
    flushPendingTools(request, session, now);
    await finalizeRequest(request, now, markdownPath, eventName);
    if (session.activeRequestId === request.requestId) session.activeRequestId = null;
    session.pendingTools = {};
  }
}

state.sessions[sessionId] = session;
await writeJsonFile(statePath, state);
} finally {
  await releaseLock();
}

process.stdout.write(JSON.stringify({
  continue: true,
  suppressOutput: true
}));

function createRequest(requestId, currentSessionId, startedAt, hookInput, userPromptSummary) {
  return {
    requestId,
    sessionId: currentSessionId,
    startedAt: startedAt.toISOString(),
    userPromptSummary,
    cwd: hookInput.cwd || '',
    permissionMode: hookInput.permission_mode || '',
    toolCalls: [],
    toolCallCounter: 0,
    hookEvents: [],
    notes: []
  };
}

async function finalizeActiveRequestIfNeeded(session, endedAt, outputPath) {
  const activeRequest = session.activeRequestId ? session.requests[session.activeRequestId] : null;
  if (!activeRequest || activeRequest.markdownWrittenAt) return;
  flushPendingTools(activeRequest, session, endedAt);
  activeRequest.notes.push('在收到 Stop 或 SessionEnd 前已收到下一条 UserPromptSubmit，上一条请求已自动收口。');
  await finalizeRequest(activeRequest, endedAt, outputPath, 'ImplicitNextPrompt');
  session.activeRequestId = null;
  session.pendingTools = {};
}

async function finalizeRequest(request, endedAt, outputPath, terminalEventName) {
  request.endedAt = endedAt.toISOString();
  request.durationMs = Math.max(0, endedAt.getTime() - new Date(request.startedAt || endedAt).getTime());
  if (request.markdownWrittenAt) return;
  await ensureMarkdownHeader(outputPath);
  await fs.promises.appendFile(outputPath, renderMarkdown(request, terminalEventName), 'utf8');
  request.markdownWrittenAt = endedAt.toISOString();
}

function completeToolCall(request, session, hookInput, endedAt, status) {
  const key = toolKey(hookInput);
  const pending = session.pendingTools[key];
  const toolUseId = hookInput.tool_use_id || pending?.toolUseId || null;
  if (toolUseId && request.toolCalls.some(call => call.toolUseId === toolUseId)) {
    delete session.pendingTools[key];
    return;
  }

  const startedAt = pending?.startedAt || null;
  const toolCallDurationMs = reportedDurationValue(hookInput.duration_ms);
  const toolWindowDurationMs = elapsedDurationValue(startedAt, endedAt);
  request.toolCallCounter = Number(request.toolCallCounter || 0) + 1;
  request.toolCalls.push({
    callIndex: request.toolCallCounter,
    toolUseId,
    toolName: hookInput.tool_name || pending?.toolName || 'unknown-tool',
    startedAt,
    endedAt: endedAt.toISOString(),
    toolCallDurationMs,
    toolWindowDurationMs,
    reportedExecutionMs: toolCallDurationMs,
    observedElapsedMs: toolWindowDurationMs,
    durationMs: toolCallDurationMs,
    inputSummary: pending?.inputSummary || summarizeToolInput(hookInput.tool_name, hookInput.tool_input),
    rationaleSummary: pending?.rationaleSummary || inferToolRationale(hookInput.tool_name, hookInput.tool_input),
    resultSummary: status === 'success' ? summarizeSuccessfulResponse(toolResponseValue(hookInput)) : summarizeNonSuccess(hookInput, status),
    status
  });
  delete session.pendingTools[key];
}

function flushPendingTools(request, session, endedAt) {
  for (const [key, pending] of Object.entries(session.pendingTools || {})) {
    const toolUseId = pending.toolUseId || null;
    if (toolUseId && request.toolCalls.some(call => call.toolUseId === toolUseId)) {
      delete session.pendingTools[key];
      continue;
    }
    request.toolCallCounter = Number(request.toolCallCounter || 0) + 1;
    const toolWindowDurationMs = elapsedDurationValue(pending.startedAt, endedAt);
    request.toolCalls.push({
      callIndex: request.toolCallCounter,
      toolUseId,
      toolName: pending.toolName || 'unknown-tool',
      startedAt: pending.startedAt || null,
      endedAt: endedAt.toISOString(),
      toolCallDurationMs: null,
      toolWindowDurationMs,
      reportedExecutionMs: null,
      observedElapsedMs: toolWindowDurationMs,
      durationMs: null,
      inputSummary: pending.inputSummary || '',
      rationaleSummary: pending.rationaleSummary || '',
      resultSummary: '已捕获 PreToolUse，但未收到 PostToolUse、PostToolUseFailure 或 PermissionDenied 完成事件。',
      status: 'unresolved'
    });
    delete session.pendingTools[key];
  }
}

function reportedDurationValue(reportedDurationMs) {
  if (reportedDurationMs == null || reportedDurationMs === '') return null;
  const reported = Number(reportedDurationMs);
  return Number.isFinite(reported) && reported >= 0 ? Math.round(reported) : null;
}

function elapsedDurationValue(startedAt, endedAt) {
  if (!startedAt) return null;
  const startMs = new Date(startedAt).getTime();
  return Number.isFinite(startMs) ? Math.max(0, endedAt.getTime() - startMs) : null;
}

async function acquireFileLock(lockPath) {
  const deadline = Date.now() + 8000;
  while (true) {
    try {
      const handle = await fs.promises.open(lockPath, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
      return async () => {
        try {
          await handle.close();
        } finally {
          await fs.promises.rm(lockPath, { force: true });
        }
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const stat = await fs.promises.stat(lockPath);
        if (Date.now() - stat.mtimeMs > 15000) {
          await fs.promises.rm(lockPath, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for recorder lock: ${lockPath}`);
      await delay(25);
    }
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { hook_event_name: 'InvalidJson', raw_input_summary: redact(raw).slice(0, 500) };
  }
}

function buildEvent(hookInput, currentRequestId, at, session) {
  const response = toolResponseValue(hookInput);
  const status = hookInput.hook_event_name === 'PostToolUse'
    ? 'success'
    : hookInput.hook_event_name === 'PostToolUseFailure'
      ? (hookInput.is_interrupt ? 'interrupted' : 'failed')
      : hookInput.hook_event_name === 'PermissionDenied'
        ? 'denied'
        : undefined;
  const pending = isToolCompletionEvent(hookInput.hook_event_name)
    ? session?.pendingTools?.[toolKey(hookInput)]
    : null;
  const toolCallDurationMs = isToolCompletionEvent(hookInput.hook_event_name)
    ? reportedDurationValue(hookInput.duration_ms)
    : undefined;
  const toolWindowDurationMs = isToolCompletionEvent(hookInput.hook_event_name)
    ? elapsedDurationValue(pending?.startedAt, new Date(at))
    : undefined;
  return {
    at,
    request_id: currentRequestId,
    session_id: hookInput.session_id || '',
    event: hookInput.hook_event_name || 'Unknown',
    cwd: hookInput.cwd || '',
    permission_mode: hookInput.permission_mode || '',
    tool_name: hookInput.tool_name || undefined,
    tool_use_id: hookInput.tool_use_id || undefined,
    tool_status: status,
    tool_call_duration_ms: toolCallDurationMs,
    tool_window_duration_ms: toolWindowDurationMs,
    user_prompt_summary: hookInput.hook_event_name === 'UserPromptSubmit' ? summarizeUserPrompt(promptValue(hookInput)) : undefined,
    tool_input_summary: hookInput.tool_name ? summarizeToolInput(hookInput.tool_name, hookInput.tool_input) : undefined,
    tool_rationale_summary: hookInput.tool_name ? inferToolRationale(hookInput.tool_name, hookInput.tool_input) : undefined,
    tool_result_summary: hookInput.hook_event_name === 'PostToolUse'
      ? summarizeSuccessfulResponse(response)
      : hookInput.hook_event_name === 'PostToolUseFailure' || hookInput.hook_event_name === 'PermissionDenied'
        ? summarizeNonSuccess(hookInput, status)
        : undefined,
    reason: hookInput.reason || undefined,
    payload_schema: describePayload(hookInput),
    transcript_path_present: Boolean(hookInput.transcript_path),
    redaction: 'raw prompts, raw tool inputs, raw tool outputs, secrets, and hidden chain-of-thought are not stored'
  };
}

function promptValue(hookInput) {
  if (Object.prototype.hasOwnProperty.call(hookInput, 'prompt')) return hookInput.prompt;
  return hookInput.user_prompt;
}

function toolResponseValue(hookInput) {
  if (Object.prototype.hasOwnProperty.call(hookInput, 'tool_response')) return hookInput.tool_response;
  return hookInput.tool_result;
}

function describePayload(value) {
  const entries = Object.entries(value || {});
  return {
    keys: entries.map(([key]) => key).sort(),
    types: Object.fromEntries(entries.map(([key, item]) => [key, valueType(item)]))
  };
}

function valueType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function isToolLifecycleEvent(name) {
  return name === 'PreToolUse' || isToolCompletionEvent(name);
}

function isToolCompletionEvent(name) {
  return name === 'PostToolUse' || name === 'PostToolUseFailure' || name === 'PermissionDenied';
}

function toolKey(hookInput) {
  if (hookInput.tool_use_id) return `tool-use:${hookInput.tool_use_id}`;
  const name = hookInput.tool_name || 'unknown-tool';
  const summary = summarizeToolInput(name, hookInput.tool_input);
  return `legacy:${name}:${summary}`.slice(0, 300);
}

function summarizeUserPrompt(value) {
  return compact(redact(String(value || ''))).slice(0, 500);
}

function summarizeToolInput(toolName, value) {
  if (value == null) return '';
  const tool = String(toolName || '');
  if (typeof value === 'string') return compact(redact(value)).slice(0, 300);
  const summary = {};
  for (const [key, val] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (isSensitiveKey(lower)) {
      summary[key] = '[REDACTED]';
    } else if (['file_path', 'path', 'pattern', 'glob', 'url', 'command', 'description', 'skill', 'subagent_type', 'prompt', 'args'].includes(lower)) {
      summary[key] = compact(redact(String(val))).slice(0, lower === 'command' ? 180 : 300);
    } else if (typeof val === 'boolean' || typeof val === 'number') {
      summary[key] = val;
    } else if (Array.isArray(val)) {
      summary[key] = `[array:${val.length}]`;
    } else if (val && typeof val === 'object') {
      summary[key] = `[object keys:${Object.keys(val).slice(0, 8).join(',')}]`;
    } else if (val == null) {
      summary[key] = null;
    } else if (tool === 'Bash' || tool === 'PowerShell') {
      summary[key] = compact(redact(String(val))).slice(0, 180);
    }
  }
  return JSON.stringify(summary);
}

function summarizeSuccessfulResponse(value) {
  if (value === undefined) return '工具已成功完成，但 Hook 未提供响应内容。';
  const summary = summarizeToolResult(value);
  return summary || '工具已成功完成，响应内容为空。';
}

function summarizeNonSuccess(hookInput, status) {
  const detail = compact(redact(String(hookInput.error || hookInput.reason || ''))).slice(0, 300);
  if (detail) return detail;
  if (status === 'interrupted') return '工具执行已中断，但 Hook 未提供错误内容。';
  if (status === 'denied') return '工具执行被拒绝，但 Hook 未提供拒绝原因。';
  return '工具执行失败，但 Hook 未提供错误内容。';
}

function summarizeToolResult(value) {
  if (value == null) return value === null ? 'null' : '';
  if (typeof value === 'string') return compact(redact(value)).slice(0, 300);
  if (Array.isArray(value)) return `[array:${value.length}]`;
  if (typeof value !== 'object') return compact(redact(String(value))).slice(0, 300);
  const result = {};
  for (const [key, val] of Object.entries(value).slice(0, 12)) {
    const lower = key.toLowerCase();
    if (isSensitiveKey(lower)) {
      result[key] = '[REDACTED]';
    } else if (typeof val === 'string') {
      result[key] = compact(redact(val)).slice(0, ['stdout', 'stderr', 'output', 'error', 'message', 'result', 'summary'].includes(lower) ? 240 : 120);
    } else if (typeof val === 'boolean' || typeof val === 'number') {
      result[key] = val;
    } else if (Array.isArray(val)) {
      result[key] = `[array:${val.length}]`;
    } else if (val && typeof val === 'object') {
      result[key] = `[object keys:${Object.keys(val).slice(0, 8).join(',')}]`;
    } else if (val == null) {
      result[key] = val;
    }
  }
  return JSON.stringify(result);
}

function inferToolRationale(toolName, value) {
  const tool = String(toolName || '未知工具');
  const data = value && typeof value === 'object' ? value : {};
  if (tool === 'Read') return `读取 ${shortPath(data.file_path || data.path)}，在回答或修改前获取上下文。`;
  if (tool === 'Grep') return `搜索模式 ${quoteShort(data.pattern)}，定位相关代码或文本。`;
  if (tool === 'Glob') return `查找匹配 ${quoteShort(data.pattern)} 的文件，再进行读取或修改。`;
  if (tool === 'Edit' || tool === 'Write' || tool === 'NotebookEdit') return `按当前任务修改 ${shortPath(data.file_path || data.notebook_path || data.path)}。`;
  if (tool === 'Bash' || tool === 'PowerShell') return `运行命令 ${quoteShort(data.description || data.command)}，完成环境操作或验证。`;
  if (tool === 'Agent') return `将限定范围的任务委派给子代理：${quoteShort(data.description || data.prompt)}。`;
  if (tool === 'Skill') {
    const skillName = quoteShort(data.skill);
    const taskArgs = compact(redact(String(data.args || '')));
    return taskArgs
      ? `加载技能 ${skillName}，因为当前任务匹配该复用流程；本次交给技能处理的任务摘要为 ${quoteShort(taskArgs)}。`
      : `加载技能 ${skillName}，因为当前任务匹配该复用流程。`;
  }
  return `使用 ${tool} 执行当前任务所需操作；这是元数据摘要，不是隐藏推理。`;
}

function shortPath(value) {
  const text = compact(redact(String(value || 'unknown path')));
  return text.length > 120 ? `...${text.slice(-117)}` : text;
}

function quoteShort(value) {
  const text = compact(redact(String(value || '')));
  if (!text) return '(not captured)';
  return `"${text.slice(0, 120)}${text.length > 120 ? '...' : ''}"`;
}

function redact(text) {
  return String(text)
    .replace(/([A-Za-z0-9_\-]*token[A-Za-z0-9_\-]*\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/([A-Za-z0-9_\-]*key[A-Za-z0-9_\-]*\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/([A-Za-z0-9_\-]*secret[A-Za-z0-9_\-]*\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/(password\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/(authorization\s*[:=]\s*)[^\n,;]+/gi, '$1[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [REDACTED]')
    .replace(/sk-ant-[A-Za-z0-9._\-]+/g, 'sk-ant-[REDACTED]')
    .replace(/AKIA[0-9A-Z]{16}/g, 'AKIA[REDACTED]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[IP_REDACTED]');
}

function isSensitiveKey(key) {
  return /token|secret|password|passwd|authorization|cookie|credential|api.?key|private.?key|access.?key/i.test(key);
}

function compact(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function safeId(text) {
  return String(text || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'unknown';
}

async function readJsonFile(file, fallback) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJsonFile(file, data) {
  await fs.promises.writeFile(file, JSON.stringify(data, null, 2), 'utf8');
}

async function appendJsonLine(file, value) {
  await fs.promises.appendFile(file, JSON.stringify(value) + '\n', 'utf8');
}

async function ensureMarkdownHeader(file) {
  try {
    await fs.promises.access(file, fs.constants.F_OK);
  } catch {
    await fs.promises.writeFile(file, '# Claude Code 请求复盘\n\n本文档由 request-retrospective 插件自动生成，仅记录经过脱敏的可观察生命周期元数据；不保存隐藏思维链或原始敏感输出。\n\n', 'utf8');
  }
}

function renderMarkdown(request, terminalEventName) {
  const started = request.startedAt || '';
  const ended = request.endedAt || '';
  const duration = request.durationMs == null ? '未知' : formatMarkdownDuration(request.durationMs);
  const calls = request.toolCalls || [];
  const timing = analyzeRequestTiming(calls, request.durationMs, request.startedAt, request.endedAt);
  const hookNames = [...new Set((request.hookEvents || []).map(event => event.eventName).filter(Boolean))];
  const aggregate = aggregateToolCalls(calls);
  const aggregateTable = aggregate.map(row => `| ${escapeMd(row.toolName)} | ${row.count} | ${formatMarkdownCoverage(row.totalToolCallDurationMs, row.knownToolCallDurations, row.count)} | ${row.avgToolCallDurationMs == null ? '未知' : formatMarkdownDuration(row.avgToolCallDurationMs)} | ${formatMarkdownCoverage(row.totalToolWindowDurationMs, row.knownToolWindowDurations, row.count)} | ${row.avgToolWindowDurationMs == null ? '未知' : formatMarkdownDuration(row.avgToolWindowDurationMs)} | ${escapeMd(row.statuses)} |`).join('\n') || '| - | - | - | - | - | - | - |';
  const callTable = calls.map(call => `| ${call.callIndex || '-'} | ${escapeMd(call.toolName)} | ${escapeMd(call.startedAt || '')} | ${escapeMd(call.endedAt || '')} | ${formatMarkdownDurationValue(toolCallDurationValue(call))} | ${formatMarkdownDurationValue(toolWindowDurationValue(call))} | ${escapeMd(translateMarkdownStatus(call.status))} | ${escapeMd(call.rationaleSummary || '')} | ${escapeMd(call.inputSummary || '')} | ${escapeMd(call.resultSummary || '')} |`).join('\n') || '| - | - | - | - | - | - | - | - | - | - |';
  const notes = (request.notes || []).map(note => `- ${escapeMd(note)}`).join('\n');

  return `## ${started} - ${escapeMd(request.requestId)}\n\n` +
    `### 请求摘要\n${escapeMd(request.userPromptSummary || '（未捕获）')}\n\n` +
    `### 耗时\n- 开始：${escapeMd(started)}\n- 结束：${escapeMd(ended)}\n- 请求总耗时：${escapeMd(duration)}\n- 工具调用时长合计：${escapeMd(formatMarkdownCoverage(timing.toolCallDurationTotalMs, timing.knownToolCallDurations, calls.length))}\n- 工具窗口耗时时长（合并重叠后）：${escapeMd(formatMarkdownCoverage(timing.toolWindowCoverageMs, timing.knownToolWindowIntervals, calls.length))}\n- 非工具窗口时长：${escapeMd(formatMarkdownDurationValue(timing.nonToolWindowDurationMs))}\n- 结束事件：${escapeMd(terminalEventName)}\n\n` +
    `### 工具 / Agent / Skill 调用汇总\n| 类型 | 次数 | 工具调用时长累计 | 工具调用时长平均 | 工具窗口耗时时长累计 | 工具窗口耗时时长平均 | 状态 |\n|---|---:|---:|---:|---:|---:|---|\n${aggregateTable}\n\n` +
    `### 单次调用时间线\n| # | 类型 | 开始 | 结束 | 工具调用时长 | 工具窗口耗时时长 | 状态 | 调用目的 | 输入摘要 | 结果摘要 |\n|---:|---|---|---|---:|---:|---|---|---|---|\n${callTable}\n\n` +
    `### Hook 事件\n${hookNames.map(name => `- ${escapeMd(name)}`).join('\n') || '- 未捕获事件。'}\n\n` +
    (notes ? `### 说明\n${notes}\n\n` : '') +
    `### 记录边界\n- 工具调用时长取完成 Hook 报告的 duration_ms；工具窗口耗时时长取 PreToolUse 到完成事件或请求收口的完整经过时间。\n- 请求级工具窗口耗时时长会合并并行重叠；分类累计则是各次调用窗口之和，存在并行时可能大于请求总耗时。\n- 两种时间的差额可能包含权限等待、排队、调度、Hook/宿主开销和结果传输，当前 Hook 无法继续精确拆分。\n- Claude Code Hook 不会暴露隐藏思维链，本插件也不会记录或重建隐藏思维链。\n- 调用目的仅根据可见 Hook 元数据归纳，不是模型的私有推理。\n- 本 Markdown 不保存原始工具输入和原始工具输出。\n- 检测到的 Token、密码、Cookie、凭据和 IP 类值会被脱敏。\n\n`;
}

function formatMarkdownDuration(value) {
  const ms = Math.max(0, Math.round(Number(value)));
  if (!Number.isFinite(ms)) return '未知';
  if (ms < 1000) return `${ms} 毫秒`;
  if (ms < 60000) return `${Number((ms / 1000).toFixed(ms < 10000 ? 2 : 1))} 秒`;
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  const seconds = Number(((ms % 60000) / 1000).toFixed(1));
  const parts = [];
  if (hours) parts.push(`${hours} 小时`);
  if (minutes) parts.push(`${minutes} 分`);
  if (seconds || !parts.length) parts.push(`${seconds} 秒`);
  return parts.join(' ');
}

function translateMarkdownStatus(status) {
  return ({
    success: '成功',
    failed: '失败',
    interrupted: '已中断',
    denied: '已拒绝',
    unresolved: '未完成',
    check: '需检查',
    unknown: '未知'
  })[status] || String(status || '未知');
}

function aggregateToolCalls(calls) {
  const byTool = new Map();
  for (const call of calls) {
    const name = call.toolName || 'unknown-tool';
    const row = byTool.get(name) || {
      toolName: name,
      count: 0,
      totalToolCallDurationMs: 0,
      knownToolCallDurations: 0,
      totalToolWindowDurationMs: 0,
      knownToolWindowDurations: 0,
      statuses: new Set()
    };
    row.count += 1;

    const callDuration = toolCallDurationValue(call);
    if (callDuration != null) {
      row.totalToolCallDurationMs += callDuration;
      row.knownToolCallDurations += 1;
    }

    const windowDuration = toolWindowDurationValue(call);
    if (windowDuration != null) {
      row.totalToolWindowDurationMs += windowDuration;
      row.knownToolWindowDurations += 1;
    }

    row.statuses.add(call.status || 'unknown');
    byTool.set(name, row);
  }
  return [...byTool.values()].map(row => ({
    toolName: row.toolName,
    count: row.count,
    totalToolCallDurationMs: row.knownToolCallDurations ? row.totalToolCallDurationMs : null,
    avgToolCallDurationMs: row.knownToolCallDurations ? Math.round(row.totalToolCallDurationMs / row.knownToolCallDurations) : null,
    knownToolCallDurations: row.knownToolCallDurations,
    totalToolWindowDurationMs: row.knownToolWindowDurations ? row.totalToolWindowDurationMs : null,
    avgToolWindowDurationMs: row.knownToolWindowDurations ? Math.round(row.totalToolWindowDurationMs / row.knownToolWindowDurations) : null,
    knownToolWindowDurations: row.knownToolWindowDurations,
    statuses: [...row.statuses].map(translateMarkdownStatus).join('、')
  }));
}

function analyzeRequestTiming(calls, requestDurationMs, requestStartedAt, requestEndedAt) {
  const callDurations = calls.map(toolCallDurationValue).filter(value => value != null);
  const intervals = calls.map(toolWindowInterval).filter(Boolean);
  const toolWindowCoverageMs = calls.length === 0
    ? 0
    : intervals.length
      ? mergeIntervalDuration(intervals, requestStartedAt, requestEndedAt)
      : null;
  const normalizedRequestDuration = durationNumber(requestDurationMs) ?? elapsedDurationFromStrings(requestStartedAt, requestEndedAt);
  return {
    toolCallDurationTotalMs: calls.length === 0 ? 0 : callDurations.length ? callDurations.reduce((sum, value) => sum + value, 0) : null,
    knownToolCallDurations: callDurations.length,
    toolWindowCoverageMs,
    knownToolWindowIntervals: intervals.length,
    nonToolWindowDurationMs: normalizedRequestDuration != null && toolWindowCoverageMs != null && intervals.length === calls.length
      ? Math.max(0, normalizedRequestDuration - toolWindowCoverageMs)
      : null
  };
}

function toolCallDurationValue(call) {
  const explicit = firstDurationValue(call?.toolCallDurationMs, call?.reportedExecutionMs);
  if (explicit != null) return explicit;
  if (call?.status === 'unresolved') return null;
  return durationNumber(call?.durationMs);
}

function toolWindowDurationValue(call) {
  const explicit = firstDurationValue(call?.toolWindowDurationMs, call?.observedElapsedMs);
  return explicit ?? elapsedDurationFromStrings(call?.startedAt, call?.endedAt);
}

function toolWindowInterval(call) {
  const start = timestampValue(call?.startedAt);
  const end = timestampValue(call?.endedAt);
  return start != null && end != null && end >= start ? [start, end] : null;
}

function mergeIntervalDuration(intervals, requestStartedAt, requestEndedAt) {
  const lowerBound = timestampValue(requestStartedAt);
  const upperBound = timestampValue(requestEndedAt);
  const normalized = intervals
    .map(([start, end]) => [
      lowerBound == null ? start : Math.max(start, lowerBound),
      upperBound == null ? end : Math.min(end, upperBound)
    ])
    .filter(([start, end]) => end >= start)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  if (!normalized.length) return 0;
  let total = 0;
  let [currentStart, currentEnd] = normalized[0];
  for (let index = 1; index < normalized.length; index += 1) {
    const [start, end] = normalized[index];
    if (start <= currentEnd) {
      currentEnd = Math.max(currentEnd, end);
    } else {
      total += currentEnd - currentStart;
      currentStart = start;
      currentEnd = end;
    }
  }
  return total + currentEnd - currentStart;
}

function formatMarkdownCoverage(value, knownCount, totalCount) {
  const formatted = formatMarkdownDurationValue(value);
  return totalCount > 0 && knownCount < totalCount
    ? `${formatted}（仅 ${knownCount}/${totalCount} 次可计算）`
    : formatted;
}

function formatMarkdownDurationValue(value) {
  return value == null ? '未知' : formatMarkdownDuration(value);
}

function firstDurationValue(...values) {
  for (const value of values) {
    const normalized = durationNumber(value);
    if (normalized != null) return normalized;
  }
  return null;
}

function durationNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : null;
}

function elapsedDurationFromStrings(startedAt, endedAt) {
  const start = timestampValue(startedAt);
  const end = timestampValue(endedAt);
  return start != null && end != null && end >= start ? end - start : null;
}

function timestampValue(value) {
  if (!value) return null;
  const result = new Date(value).getTime();
  return Number.isFinite(result) ? result : null;
}

function escapeMd(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}
