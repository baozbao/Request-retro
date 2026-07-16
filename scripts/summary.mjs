#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const baseDir = process.env.CLAUDE_RETROSPECTIVE_DIR || path.join(os.homedir(), '.claude', 'request-retrospective');
const conversationArg = process.argv.find(arg => arg.startsWith('--conversation='));
const limitArg = process.argv.find(arg => arg.startsWith('--limit='));
const includeEmpty = process.argv.includes('--include-empty');
const includeAll = process.argv.includes('--all');
const shortMode = process.argv.includes('--short');
const limit = Math.max(1, Number(limitArg?.split('=')[1] || 1));
const explicitConversationId = conversationArg?.slice('--conversation='.length).trim();
const conversationId = explicitConversationId || process.env.CLAUDE_CODE_SESSION_ID || '';

const entries = conversationId
  ? await requestEntriesForConversation(path.join(baseDir, safeId(conversationId)))
  : await requestEntriesFromAllConversations(baseDir);

const printableEntries = includeEmpty ? entries : entries.filter(entry => isMeaningfulRequest(entry.request));
const orderedEntries = printableEntries.sort(compareRequestEntries);
const selectedEntries = includeAll ? orderedEntries : orderedEntries.slice(-limit);

if (selectedEntries.length) {
  if (shortMode) {
    printShortReport(selectedEntries, { includeAll, conversationId });
  } else {
    printDetailedReport(selectedEntries, { includeAll, conversationId, includeEmpty });
  }
  process.exit(0);
}

if (entries.length) {
  console.log(`当前会话没有可展示的已完成请求。`);
  console.log(`默认会排除正在执行的请求、复盘命令本身、request-unknown，以及只有 resume/SessionEnd 的空记录。`);
  console.log(`如需排查原始空记录，可添加 --include-empty。`);
  process.exit(0);
}

console.log(conversationId
  ? `在 ${baseDir} 下没有找到会话 ${safeId(conversationId)} 的请求复盘日志。`
  : `在 ${baseDir} 下没有找到请求复盘日志。`);

function printDetailedReport(selected, options) {
  const requests = selected.map(entry => entry.request);
  console.log(options.includeAll ? `# 当前会话完整复盘` : `# 上次请求完整复盘`);
  console.log(``);
  console.log(`- 会话：${options.conversationId ? safeId(options.conversationId) : '全部会话（回退模式）'}`);
  console.log(`- 日志目录：${baseDir}`);
  if (options.includeEmpty) console.log(`- 模式：包含原始空记录`);
  if (options.includeAll && requests.length > 1) printSessionTimingSummary(requests);
  console.log(``);
  for (const entry of selected) printDetailedRequest(entry.request);
  printTimingDefinition();
}

function printDetailedRequest(request) {
  const calls = request.toolCalls || [];
  const timing = analyzeRequestTiming(request);
  console.log(`## ${request.requestId || 'request-unknown'}`);
  console.log(``);
  console.log(`用户请求：${request.userPromptSummary || '（未捕获）'}`);
  console.log(`开始时间：${request.startedAt || '未知'}`);
  console.log(`结束时间：${request.endedAt || '未知'}`);
  console.log(`请求总耗时：${formatDuration(timing.requestDurationMs)}`);
  console.log(`工具调用时长合计：${formatMetricCoverage(timing.toolCallDurationTotalMs, timing.knownToolCallDurations, calls.length)}`);
  console.log(`工具窗口耗时时长（合并重叠后）：${formatMetricCoverage(timing.toolWindowCoverageMs, timing.knownToolWindowIntervals, calls.length)}`);
  console.log(`非工具窗口时长：${formatDuration(timing.nonToolWindowDurationMs)}`);
  console.log(``);
  console.log(`### 工具 / Agent / Skill 调用汇总`);
  console.log(``);
  const aggregate = aggregateToolCalls(withRequestContext(calls, request.requestId)).sort(sortAggregateRows);
  if (!aggregate.length) {
    console.log(`- 未记录工具调用。`);
  } else {
    for (const [index, row] of aggregate.entries()) {
      console.log(`#### ${index + 1}. ${row.displayName}`);
      console.log(``);
      console.log(`- **调用次数：** ${row.count} 次`);
      console.log(`- **状态：** ${formatStatusCounts(row.statusCounts)}`);
      console.log(`- **工具调用时长：** 累计 ${formatMetricCoverage(row.totalToolCallDurationMs, row.knownToolCallDurations, row.count)}｜平均 ${formatDuration(row.avgToolCallDurationMs)}｜最长单次 ${formatDuration(row.maxToolCallDurationMs)}`);
      console.log(`- **工具窗口耗时时长：** 累计 ${formatMetricCoverage(row.totalToolWindowDurationMs, row.knownToolWindowDurations, row.count)}｜平均 ${formatDuration(row.avgToolWindowDurationMs)}｜最长单次 ${formatDuration(row.maxToolWindowDurationMs)}`);
      console.log(``);
    }
  }
  console.log(`### 单次调用时间线`);
  console.log(``);
  if (!calls.length) {
    console.log(`- 未记录工具调用。`);
  } else {
    for (const call of calls) {
      console.log(`#### ${call.callIndex || '-'}. ${callDisplayName(call)} · ${translateStatus(call.status)}`);
      console.log(``);
      console.log(`- **开始：** ${call.startedAt || '未知'}`);
      console.log(`- **结束：** ${call.endedAt || '未知'}`);
      console.log(`- **工具调用时长：** ${formatDuration(toolCallDurationMs(call))}`);
      console.log(`- **工具窗口耗时时长：** ${formatDuration(toolWindowDurationMs(call))}`);
      console.log(`- **调用目的：** ${displayRationale(call.rationaleSummary)}`);
      console.log(`- **输入摘要：** ${call.inputSummary || '（未捕获）'}`);
      console.log(`- **结果摘要：** ${call.resultSummary || '（未捕获）'}`);
      console.log(``);
    }
  }
}

function printShortReport(selected, options) {
  const requests = selected.map(entry => entry.request);
  const allCalls = requests.flatMap(request => withRequestContext(request.toolCalls || [], request.requestId));
  const aggregate = aggregateToolCalls(allCalls).sort(sortAggregateRows);

  console.log(options.includeAll ? `# 当前会话极简复盘` : `# 上次请求极简复盘`);
  console.log(``);
  console.log(`- 会话：${options.conversationId ? safeId(options.conversationId) : '全部会话（回退模式）'}`);
  console.log(`- 已完成请求：${requests.length} 条`);
  if (options.includeAll && requests.length > 1) printSessionTimingSummary(requests);
  console.log(``);
  console.log(`## 请求概览`);
  console.log(``);

  requests.forEach((request, index) => {
    const calls = request.toolCalls || [];
    const timing = analyzeRequestTiming(request);
    const requestLabel = options.includeAll ? `请求 ${index + 1}` : `上次请求`;
    console.log(`${index + 1}. **${requestLabel} · ${request.requestId || 'request-unknown'}**`);
    console.log(`   - **内容：** ${request.userPromptSummary || '（未捕获）'}`);
    console.log(`   - **请求总耗时：** ${formatDuration(timing.requestDurationMs)}；调用 ${calls.length} 次；${formatCallStatuses(calls)}`);
    console.log(`   - **工具调用时长：** 合计 ${formatMetricCoverage(timing.toolCallDurationTotalMs, timing.knownToolCallDurations, calls.length)}`);
    console.log(`   - **工具窗口耗时时长：** ${formatMetricCoverage(timing.toolWindowCoverageMs, timing.knownToolWindowIntervals, calls.length)}（已合并重叠）`);
    console.log(`   - **非工具窗口时长：** ${formatDuration(timing.nonToolWindowDurationMs)}`);
    console.log(`   - **主要调用：** ${formatTopTools(calls)}`);
    console.log(``);
  });

  console.log(``);
  console.log(`## 工具 / Agent / Skill 调用汇总（按次数排序）`);
  console.log(``);

  if (!aggregate.length) {
    console.log(`- 未记录工具、Agent 或 Skill 调用。`);
  } else {
    aggregate.forEach((row, index) => {
      console.log(`### ${index + 1}. ${row.displayName}`);
      console.log(``);
      console.log(`- **调用次数：** ${row.count} 次`);
      console.log(`- **状态：** ${formatStatusCounts(row.statusCounts)}`);
      console.log(`- **工具调用时长：** 累计 ${formatMetricCoverage(row.totalToolCallDurationMs, row.knownToolCallDurations, row.count)}｜平均 ${formatDuration(row.avgToolCallDurationMs)}｜最长 ${formatDuration(row.maxToolCallDurationMs)}`);
      console.log(`- **工具窗口耗时时长：** 累计 ${formatMetricCoverage(row.totalToolWindowDurationMs, row.knownToolWindowDurations, row.count)}｜平均 ${formatDuration(row.avgToolWindowDurationMs)}｜最长 ${formatDuration(row.maxToolWindowDurationMs)}`);
      console.log(`- **主要用途：** ${formatPurposeSummary(row)}`);
      console.log(`- **次数/时间说明：** ${buildUsageExplanation(row)}`);
      console.log(``);
    });
  }

  console.log(``);
  printTimingDefinition();
}

function printSessionTimingSummary(requests) {
  const summary = summarizeRequestTimings(requests);
  console.log(`- 各请求总耗时合计：${formatMetricCoverage(summary.requestDurationTotalMs, summary.knownRequestDurations, requests.length)}`);
  console.log(`- 工具调用时长合计：${formatMetricCoverage(summary.toolCallDurationTotalMs, summary.knownToolCallRequests, requests.length, '请求')}`);
  console.log(`- 工具窗口耗时时长合计：${formatMetricCoverage(summary.toolWindowCoverageTotalMs, summary.knownToolWindowRequests, requests.length, '请求')}（各请求内已合并重叠）`);
  console.log(`- 非工具窗口时长合计：${formatMetricCoverage(summary.nonToolWindowDurationTotalMs, summary.knownNonToolWindowRequests, requests.length, '请求')}`);
}

function printTimingDefinition() {
  console.log(`> 时间口径：工具调用时长取完成 Hook 报告的 duration_ms；工具窗口耗时时长取 PreToolUse 到 PostToolUse、PostToolUseFailure、PermissionDenied 或请求收口的完整经过时间。请求概览会合并并行重叠窗口；分类累计是各次调用窗口之和，存在并行时可能大于请求总耗时。两种时间的差额可能包含权限等待、排队、调度、Hook/宿主开销和结果传输，当前 Hook 无法继续精确拆分。调用目的仅根据可见 Hook 元数据归纳，不包含隐藏思维链。`);
}

function withRequestContext(calls, requestId) {
  return calls.map(call => ({ ...call, requestId }));
}

function callIdentity(call) {
  const toolName = String(call?.toolName || '未知工具');
  const detailName = specializedCallName(call);
  return {
    toolName,
    detailName,
    displayName: detailName ? `${toolName}：${detailName}` : toolName,
    key: `${toolName} ${detailName || ''}`
  };
}

function callDisplayName(call) {
  return callIdentity(call).displayName;
}

function specializedCallName(call) {
  if (call?.toolName !== 'Skill') return '';
  return extractSummaryField(call.inputSummary, 'skill') || extractSkillFromRationale(call.rationaleSummary);
}

function extractSummaryField(inputSummary, field) {
  if (!inputSummary) return '';
  try {
    const parsed = JSON.parse(inputSummary);
    const value = parsed?.[field];
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    const pattern = new RegExp(`(?:^|[,{\\s])['"]?${escapeRegex(field)}['"]?\\s*[:=]\\s*['"]([^'"]+)['"]`, 'i');
    return String(inputSummary).match(pattern)?.[1]?.trim() || '';
  }
}

function extractSkillFromRationale(value) {
  const text = String(value || '').trim();
  const match = text.match(/^(?:加载技能|Load skill)\s+["“]?(.+?)["”]?[，,]\s*(?:因为|because)/i);
  return match?.[1]?.trim() || '';
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function aggregateToolCalls(calls) {
  const byTool = new Map();
  calls.forEach((call, order) => {
    const identity = callIdentity(call);
    const row = byTool.get(identity.key) || {
      toolName: identity.toolName,
      detailName: identity.detailName,
      displayName: identity.displayName,
      firstOrder: order,
      count: 0,
      totalToolCallDurationMs: 0,
      knownToolCallDurations: 0,
      maxToolCallDurationMs: null,
      totalToolWindowDurationMs: 0,
      knownToolWindowDurations: 0,
      maxToolWindowDurationMs: null,
      statusCounts: new Map(),
      rationaleCounts: new Map(),
      inputSummaries: new Set(),
      requestIds: new Set()
    };
    row.count += 1;

    const callDuration = toolCallDurationMs(call);
    if (callDuration != null) {
      row.totalToolCallDurationMs += callDuration;
      row.knownToolCallDurations += 1;
      row.maxToolCallDurationMs = row.maxToolCallDurationMs == null
        ? callDuration
        : Math.max(row.maxToolCallDurationMs, callDuration);
    }

    const windowDuration = toolWindowDurationMs(call);
    if (windowDuration != null) {
      row.totalToolWindowDurationMs += windowDuration;
      row.knownToolWindowDurations += 1;
      row.maxToolWindowDurationMs = row.maxToolWindowDurationMs == null
        ? windowDuration
        : Math.max(row.maxToolWindowDurationMs, windowDuration);
    }

    const status = call.status || 'unknown';
    row.statusCounts.set(status, (row.statusCounts.get(status) || 0) + 1);
    const rationale = displayRationale(call.rationaleSummary);
    if (rationale && rationale !== '（未捕获）') {
      row.rationaleCounts.set(rationale, (row.rationaleCounts.get(rationale) || 0) + 1);
    }
    if (call.inputSummary) row.inputSummaries.add(call.inputSummary);
    if (call.requestId) row.requestIds.add(call.requestId);
    byTool.set(identity.key, row);
  });

  return [...byTool.values()].map(row => ({
    ...row,
    totalToolCallDurationMs: row.knownToolCallDurations ? row.totalToolCallDurationMs : null,
    avgToolCallDurationMs: row.knownToolCallDurations
      ? Math.round(row.totalToolCallDurationMs / row.knownToolCallDurations)
      : null,
    totalToolWindowDurationMs: row.knownToolWindowDurations ? row.totalToolWindowDurationMs : null,
    avgToolWindowDurationMs: row.knownToolWindowDurations
      ? Math.round(row.totalToolWindowDurationMs / row.knownToolWindowDurations)
      : null
  }));
}

function sortAggregateRows(a, b) {
  if (b.count !== a.count) return b.count - a.count;
  const windowDiff = (b.totalToolWindowDurationMs ?? -1) - (a.totalToolWindowDurationMs ?? -1);
  if (windowDiff) return windowDiff;
  const callDiff = (b.totalToolCallDurationMs ?? -1) - (a.totalToolCallDurationMs ?? -1);
  return callDiff || a.firstOrder - b.firstOrder;
}

function formatPurposeSummary(row) {
  const purposes = [...row.rationaleCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .slice(0, 2)
    .map(([text, count]) => count > 1 ? `${text}（${count} 次）` : text);
  return purposes.length ? purposes.join('；') : '未记录可用的调用目的摘要。';
}

function buildUsageExplanation(row) {
  let countExplanation;
  const uniqueInputs = row.inputSummaries.size;
  const requestCount = row.requestIds.size;

  if (row.count === 1) {
    countExplanation = '仅调用 1 次';
  } else if (uniqueInputs === row.count) {
    countExplanation = `${row.count} 次调用对应 ${uniqueInputs} 个不同输入目标，次数主要来自分目标处理`;
  } else if (uniqueInputs > 1) {
    countExplanation = `${row.count} 次调用涉及 ${uniqueInputs} 个不同输入目标，其中存在重复输入，可能属于复查或重试`;
  } else if (uniqueInputs === 1) {
    countExplanation = `${row.count} 次调用集中在同一输入目标，存在重复处理；具体动机无法由 Hook 元数据确认`;
  } else {
    countExplanation = `记录到 ${row.count} 次调用，但输入摘要不足，无法进一步拆分次数来源`;
  }

  if (requestCount > 1) countExplanation += `，分布在 ${requestCount} 个请求中`;

  const timeParts = [];
  if (!row.knownToolWindowDurations) {
    timeParts.push('没有可计算的工具窗口耗时时长');
  } else if (row.totalToolWindowDurationMs === 0) {
    timeParts.push('工具窗口耗时时长均接近 0 毫秒');
  } else {
    const percent = Math.round((row.maxToolWindowDurationMs / row.totalToolWindowDurationMs) * 100);
    timeParts.push(`最长单次工具窗口 ${formatDuration(row.maxToolWindowDurationMs)}，占窗口累计约 ${percent}%`);
    if (row.knownToolWindowDurations < row.count) {
      timeParts.push(`仅 ${row.knownToolWindowDurations}/${row.count} 次可计算工具窗口`);
    }
  }

  if (!row.knownToolCallDurations) {
    timeParts.push('没有可用的工具调用时长');
  } else if (row.knownToolCallDurations < row.count) {
    timeParts.push(`仅 ${row.knownToolCallDurations}/${row.count} 次有 Hook 报告的工具调用时长`);
  }

  if (
    row.knownToolWindowDurations === row.count &&
    row.knownToolCallDurations === row.count &&
    row.totalToolWindowDurationMs > row.totalToolCallDurationMs
  ) {
    const difference = row.totalToolWindowDurationMs - row.totalToolCallDurationMs;
    timeParts.push(`窗口累计比工具调用累计多 ${formatDuration(difference)}，差额无法由 Hook 继续精确归因`);
  }

  return `${countExplanation}；${timeParts.join('；')}。`;
}

function analyzeRequestTiming(request) {
  const calls = Array.isArray(request.toolCalls) ? request.toolCalls : [];
  const requestDuration = requestDurationMs(request);
  const toolCallValues = calls.map(toolCallDurationMs).filter(value => value != null);
  const windowIntervals = calls.map(toolWindowInterval).filter(Boolean);
  const toolWindowCoverage = calls.length === 0
    ? 0
    : windowIntervals.length
      ? mergeIntervalDuration(windowIntervals, request.startedAt, request.endedAt)
      : null;
  const exactWindowCoverage = calls.length === windowIntervals.length;

  return {
    requestDurationMs: requestDuration,
    toolCallDurationTotalMs: calls.length === 0 ? 0 : toolCallValues.length ? sumNumbers(toolCallValues) : null,
    knownToolCallDurations: toolCallValues.length,
    toolWindowCoverageMs: toolWindowCoverage,
    knownToolWindowIntervals: windowIntervals.length,
    nonToolWindowDurationMs: requestDuration != null && toolWindowCoverage != null && exactWindowCoverage
      ? Math.max(0, requestDuration - toolWindowCoverage)
      : null
  };
}

function summarizeRequestTimings(requests) {
  const timings = requests.map(analyzeRequestTiming);
  const requestDurations = collectKnown(timings.map(timing => timing.requestDurationMs));
  const toolCallDurations = collectKnown(timings.map(timing => timing.toolCallDurationTotalMs));
  const toolWindowDurations = collectKnown(timings.map(timing => timing.toolWindowCoverageMs));
  const nonToolDurations = collectKnown(timings.map(timing => timing.nonToolWindowDurationMs));
  return {
    requestDurationTotalMs: requestDurations.total,
    knownRequestDurations: requestDurations.count,
    toolCallDurationTotalMs: toolCallDurations.total,
    knownToolCallRequests: toolCallDurations.count,
    toolWindowCoverageTotalMs: toolWindowDurations.total,
    knownToolWindowRequests: toolWindowDurations.count,
    nonToolWindowDurationTotalMs: nonToolDurations.total,
    knownNonToolWindowRequests: nonToolDurations.count
  };
}

function toolCallDurationMs(call) {
  const explicit = firstDuration(call?.toolCallDurationMs, call?.reportedExecutionMs);
  if (explicit != null) return explicit;
  if (call?.status === 'unresolved') return null;
  return durationNumber(call?.durationMs);
}

function toolWindowDurationMs(call) {
  const explicit = firstDuration(call?.toolWindowDurationMs, call?.observedElapsedMs);
  if (explicit != null) return explicit;
  return durationBetween(call?.startedAt, call?.endedAt);
}

function toolWindowInterval(call) {
  const start = timestampMs(call?.startedAt);
  const end = timestampMs(call?.endedAt);
  return start != null && end != null && end >= start ? [start, end] : null;
}

function requestDurationMs(request) {
  const explicit = durationNumber(request?.durationMs);
  return explicit != null ? explicit : durationBetween(request?.startedAt, request?.endedAt);
}

function mergeIntervalDuration(intervals, requestStartedAt, requestEndedAt) {
  const lowerBound = timestampMs(requestStartedAt);
  const upperBound = timestampMs(requestEndedAt);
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

function firstDuration(...values) {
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

function durationBetween(startedAt, endedAt) {
  const start = timestampMs(startedAt);
  const end = timestampMs(endedAt);
  return start != null && end != null && end >= start ? end - start : null;
}

function timestampMs(value) {
  if (!value) return null;
  const result = new Date(value).getTime();
  return Number.isFinite(result) ? result : null;
}

function collectKnown(values) {
  const known = values.filter(value => value != null);
  return {
    total: known.length ? sumNumbers(known) : null,
    count: known.length
  };
}

function sumNumbers(values) {
  return values.reduce((sum, value) => sum + value, 0);
}

function formatMetricCoverage(value, knownCount, totalCount, unit = '次') {
  const formatted = formatDuration(value);
  if (totalCount > 0 && knownCount < totalCount) {
    return `${formatted}（仅 ${knownCount}/${totalCount} ${unit}可计算）`;
  }
  return formatted;
}

function formatTopTools(calls) {
  if (!calls.length) return '无工具调用';
  const rows = aggregateToolCalls(withRequestContext(calls, '')).sort(sortAggregateRows);
  const shown = rows.slice(0, 3).map(row => `${row.displayName}×${row.count}`);
  if (rows.length > 3) shown.push(`另 ${rows.length - 3} 类`);
  return shown.join('、');
}

function formatCallStatuses(calls) {
  if (!calls.length) return '无工具调用';
  const counts = new Map();
  for (const call of calls) {
    const status = call.status || 'unknown';
    counts.set(status, (counts.get(status) || 0) + 1);
  }
  return formatStatusCounts(counts);
}

function formatStatusCounts(statusCounts) {
  const priority = ['success', 'failed', 'interrupted', 'denied', 'unresolved', 'check', 'unknown'];
  const entries = [...statusCounts.entries()].sort((a, b) => {
    const aIndex = priority.indexOf(a[0]);
    const bIndex = priority.indexOf(b[0]);
    return (aIndex < 0 ? priority.length : aIndex) - (bIndex < 0 ? priority.length : bIndex);
  });
  return entries.length
    ? entries.map(([status, count]) => `${translateStatus(status)} ${count}`).join('、')
    : '无状态记录';
}

function translateStatus(status) {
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

function displayRationale(value) {
  const text = String(value || '').trim();
  if (!text) return '（未捕获）';

  let match = text.match(/^Inspect (.+) to gather context before answering or editing\.$/);
  if (match) return `读取 ${match[1]}，在回答或修改前获取上下文。`;
  match = text.match(/^Search for pattern (.+) to locate relevant code or text\.$/);
  if (match) return `搜索模式 ${match[1]}，定位相关代码或文本。`;
  match = text.match(/^Find files matching (.+) before reading or changing them\.$/);
  if (match) return `查找匹配 ${match[1]} 的文件，再进行读取或修改。`;
  match = text.match(/^Modify (.+) according to the current task\.$/);
  if (match) return `按当前任务修改 ${match[1]}。`;
  match = text.match(/^Run command (.+) for environment or verification work\.$/);
  if (match) return `运行命令 ${match[1]}，完成环境操作或验证。`;
  match = text.match(/^Delegate a scoped task to a subagent: (.+)\.$/);
  if (match) return `将限定范围的任务委派给子代理：${match[1]}。`;
  match = text.match(/^加载技能\s+(.+?)，因为当前任务匹配该复用流程；本次交给技能处理的任务摘要为\s+(.+)。$/);
  if (match) return `加载技能 ${match[1]}，因为当前任务匹配该复用流程；本次交给技能处理的任务摘要为 ${match[2]}。`;
  match = text.match(/^Load skill (.+) because the task matches that reusable workflow\.$/);
  if (match) return `加载技能 ${match[1]}，因为当前任务匹配该复用流程。`;
  match = text.match(/^Use (.+) for a task-specific action; this is a metadata summary, not hidden reasoning\.$/);
  if (match) return `使用 ${match[1]} 执行当前任务所需操作；这是元数据摘要，不是隐藏推理。`;
  return text;
}

function formatDuration(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未知';
  const ms = Math.max(0, Math.round(value));
  if (ms < 1000) return `${ms} 毫秒`;
  if (ms < 60000) return `${trimNumber(ms / 1000, ms < 10000 ? 2 : 1)} 秒`;

  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  const seconds = (ms % 60000) / 1000;
  const parts = [];
  if (hours) parts.push(`${hours} 小时`);
  if (minutes) parts.push(`${minutes} 分`);
  if (seconds || !parts.length) parts.push(`${trimNumber(seconds, 1)} 秒`);
  return parts.join(' ');
}

function trimNumber(value, digits) {
  return Number(value.toFixed(digits)).toString();
}

async function requestEntriesFromAllConversations(base) {
  const dirs = await conversationDirs(base);
  const groups = await Promise.all(dirs.map(dir => requestEntriesForConversation(dir.full)));
  return groups.flat();
}

async function requestEntriesForConversation(conversationDir) {
  const statePath = path.join(conversationDir, 'state.json');
  const markdownPath = path.join(conversationDir, 'retrospective.md');
  const eventsPath = path.join(conversationDir, 'events.jsonl');
  const state = await readJsonFile(statePath, null);
  if (!state) return [];
  const requests = Object.values(state.sessions || {}).flatMap(session => Object.values(session.requests || {}));
  return requests.map(request => ({
    request,
    conversationDir,
    conversationId: path.basename(conversationDir),
    markdownPath,
    eventsPath,
    statePath
  }));
}

async function conversationDirs(base) {
  let entries;
  try {
    entries = await fs.promises.readdir(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.join(base, entry.name);
    try {
      const stat = await fs.promises.stat(full);
      dirs.push({ full, mtimeMs: stat.mtimeMs });
    } catch {}
  }
  dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return dirs;
}

function isMeaningfulRequest(request) {
  if (!request || request.requestId === 'request-unknown') return false;
  if (!request.endedAt && !request.markdownWrittenAt) return false;
  if (isSummaryCommandRequest(request)) return false;
  const prompt = String(request.userPromptSummary || '').trim();
  const hasPrompt = Boolean(prompt && prompt !== '(not captured)' && prompt !== '（未捕获）');
  const hasCalls = Array.isArray(request.toolCalls) && request.toolCalls.length > 0;
  return hasPrompt || hasCalls;
}

function isSummaryCommandRequest(request) {
  const prompt = String(request?.userPromptSummary || '').trim();
  if (/^\/(?:request-retrospective:)?(?:request-retrospective-summary|request-retrospective-session-summary|request-retrospective-short|request-retrospective-session-short|request-retrospective-status)(?:\s|$)/i.test(prompt)) {
    return true;
  }
  if (prompt && prompt !== '(not captured)' && prompt !== '（未捕获）') return false;

  const calls = Array.isArray(request?.toolCalls) ? request.toolCalls : [];
  if (!calls.length) return false;
  return calls.every(call => /scripts[\\/]summary\.mjs/i.test([
    call.inputSummary,
    call.rationaleSummary,
    call.resultSummary
  ].filter(Boolean).join(' ')));
}

function compareRequestEntries(a, b) {
  return requestTime(a.request).localeCompare(requestTime(b.request));
}

function requestTime(request) {
  return String(request?.endedAt || request?.startedAt || '');
}

async function readJsonFile(file, fallback) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function safeId(text) {
  return String(text || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'unknown';
}
