#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const recorderPath = path.join(root, 'hooks', 'recorder.mjs');
const summaryPath = path.join(root, 'scripts', 'summary.mjs');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'request-retro-smoke-'));
const environment = {
  ...process.env,
  CLAUDE_RETROSPECTIVE_DIR: tempRoot
};

const results = [];

try {
  testRecorderLifecycle();
  testSyntheticSummaryCompatibility();
  console.log(`\n${results.length} smoke assertions passed.`);
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

function testRecorderLifecycle() {
  const sessionId = 'synthetic-recorder-session';

  runRecorder({
    hook_event_name: 'UserPromptSubmit',
    session_id: sessionId,
    prompt: 'Build a synthetic dashboard without real project data.'
  });

  runRecorder({
    hook_event_name: 'PreToolUse',
    session_id: sessionId,
    tool_use_id: 'skill-1',
    tool_name: 'Skill',
    tool_input: {
      skill: 'example:design-review',
      args: 'Review the synthetic dashboard requirements.'
    }
  });
  runRecorder({
    hook_event_name: 'PostToolUse',
    session_id: sessionId,
    tool_use_id: 'skill-1',
    tool_name: 'Skill',
    duration_ms: 8,
    tool_response: { success: true }
  });

  runRecorder({
    hook_event_name: 'PreToolUse',
    session_id: sessionId,
    tool_use_id: 'write-1',
    tool_name: 'Write',
    tool_input: { file_path: '/tmp/synthetic-dashboard.html' }
  });
  runRecorder({
    hook_event_name: 'PostToolUseFailure',
    session_id: sessionId,
    tool_use_id: 'write-1',
    tool_name: 'Write',
    duration_ms: 12,
    error: 'Synthetic write failure.'
  });

  runRecorder({
    hook_event_name: 'PreToolUse',
    session_id: sessionId,
    tool_use_id: 'agent-1',
    tool_name: 'Agent',
    tool_input: {
      description: 'Synthetic delegated check',
      prompt: 'Inspect only synthetic data.'
    }
  });
  runRecorder({
    hook_event_name: 'PostToolUseFailure',
    session_id: sessionId,
    tool_use_id: 'agent-1',
    tool_name: 'Agent',
    duration_ms: 5,
    is_interrupt: true,
    error: 'Synthetic interruption.'
  });

  runRecorder({
    hook_event_name: 'PreToolUse',
    session_id: sessionId,
    tool_use_id: 'bash-1',
    tool_name: 'Bash',
    tool_input: {
      command: 'node --version',
      description: 'Check synthetic runtime'
    }
  });
  runRecorder({
    hook_event_name: 'PermissionDenied',
    session_id: sessionId,
    tool_use_id: 'bash-1',
    tool_name: 'Bash',
    reason: 'Synthetic permission denial.'
  });

  runRecorder({
    hook_event_name: 'PreToolUse',
    session_id: sessionId,
    tool_use_id: 'read-1',
    tool_name: 'Read',
    tool_input: { file_path: '/tmp/synthetic-dashboard.html' }
  });

  runRecorder({
    hook_event_name: 'Stop',
    session_id: sessionId
  });

  const sessionDir = path.join(tempRoot, sessionId);
  const state = readJson(path.join(sessionDir, 'state.json'));
  const request = state.sessions[sessionId].requests['request-0001'];
  const calls = request.toolCalls;

  ok(calls.length === 5, 'recorder stores every synthetic call independently');
  ok(calls.map(call => call.status).join(',') === 'success,failed,interrupted,denied,unresolved', 'recorder stores success, failure, interruption, denial, and unresolved statuses');

  const skill = calls[0];
  ok(skill.toolCallDurationMs === 8, 'recorder stores Hook-reported tool call duration');
  ok(Number.isFinite(skill.toolWindowDurationMs), 'recorder stores observed tool window duration');
  ok(skill.rationaleSummary.includes('example:design-review'), 'Skill rationale includes the concrete Skill name');
  ok(skill.rationaleSummary.includes('Review the synthetic dashboard requirements'), 'Skill rationale includes visible Skill args');

  const unresolved = calls[4];
  ok(unresolved.toolCallDurationMs === null, 'unresolved call does not invent a tool call duration');
  ok(Number.isFinite(unresolved.toolWindowDurationMs), 'unresolved call keeps its observable window duration');

  const events = fs.readFileSync(path.join(sessionDir, 'events.jsonl'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map(line => JSON.parse(line));
  const postSkill = events.find(event => event.event === 'PostToolUse' && event.tool_use_id === 'skill-1');
  ok(postSkill.tool_call_duration_ms === 8, 'event stream stores tool call duration');
  ok(Number.isFinite(postSkill.tool_window_duration_ms), 'event stream stores tool window duration');

  const markdown = fs.readFileSync(path.join(sessionDir, 'retrospective.md'), 'utf8');
  ok(markdown.includes('工具调用时长'), 'automatic Markdown includes tool call duration');
  ok(markdown.includes('工具窗口耗时时长'), 'automatic Markdown includes tool window duration');

  const shortOutput = runSummary(sessionId, '--short');
  const sessionShortOutput = runSummary(sessionId, '--all', '--short');
  const fullOutput = runSummary(sessionId);
  const sessionFullOutput = runSummary(sessionId, '--all');

  for (const [name, output] of [
    ['last short', shortOutput],
    ['session short', sessionShortOutput],
    ['last full', fullOutput],
    ['session full', sessionFullOutput]
  ]) {
    ok(output.includes('工具调用时长'), `${name} summary includes tool call duration`);
    ok(output.includes('工具窗口耗时时长'), `${name} summary includes tool window duration`);
    ok(output.includes('Skill：example:design-review'), `${name} summary includes the concrete Skill name`);
  }
}

function testSyntheticSummaryCompatibility() {
  const sessionId = 'synthetic-history-session';
  const sessionDir = path.join(tempRoot, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });

  const requests = {
    'request-0001': {
      requestId: 'request-0001',
      startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:00:10.000Z',
      durationMs: 10000,
      userPromptSummary: 'Synthetic overlapping window test.',
      toolCalls: [
        {
          callIndex: 1,
          toolName: 'Skill',
          startedAt: '2026-01-01T00:00:01.000Z',
          endedAt: '2026-01-01T00:00:05.000Z',
          durationMs: 100,
          status: 'success',
          inputSummary: '{"skill":"example:planning","args":"Plan synthetic work"}',
          rationaleSummary: '加载技能 "example:planning"，因为当前任务匹配该复用流程。',
          resultSummary: 'Synthetic success.'
        },
        {
          callIndex: 2,
          toolName: 'Read',
          startedAt: '2026-01-01T00:00:03.000Z',
          endedAt: '2026-01-01T00:00:07.000Z',
          durationMs: 200,
          status: 'success',
          inputSummary: '{"file_path":"/tmp/synthetic.txt"}',
          rationaleSummary: 'Read a synthetic file.',
          resultSummary: 'Synthetic success.'
        },
        {
          callIndex: 3,
          toolName: 'Skill',
          startedAt: '2026-01-01T00:00:08.000Z',
          endedAt: '2026-01-01T00:00:09.000Z',
          toolCallDurationMs: 50,
          toolWindowDurationMs: 1000,
          reportedExecutionMs: 50,
          observedElapsedMs: 1000,
          durationMs: 50,
          status: 'success',
          inputSummary: '{"skill":"example:review","args":"Review synthetic work"}',
          rationaleSummary: '加载技能 "example:review"，因为当前任务匹配该复用流程。',
          resultSummary: 'Synthetic success.'
        }
      ]
    },
    'request-0002': {
      requestId: 'request-0002',
      startedAt: '2026-01-01T00:01:00.000Z',
      endedAt: '2026-01-01T00:01:05.000Z',
      durationMs: 5000,
      userPromptSummary: 'Synthetic legacy unresolved test.',
      toolCalls: [
        {
          callIndex: 1,
          toolName: 'Bash',
          startedAt: '2026-01-01T00:01:01.000Z',
          endedAt: '2026-01-01T00:01:04.000Z',
          durationMs: 3000,
          status: 'unresolved',
          inputSummary: '{"description":"Synthetic unresolved command"}',
          rationaleSummary: 'Run a synthetic command.',
          resultSummary: 'Synthetic unresolved call.'
        }
      ]
    },
    'request-0003': {
      requestId: 'request-0003',
      startedAt: '2026-01-01T00:02:00.000Z',
      endedAt: '2026-01-01T00:02:01.000Z',
      durationMs: 1000,
      userPromptSummary: '/request-retrospective:request-retrospective-session-short',
      toolCalls: []
    }
  };

  fs.writeFileSync(path.join(sessionDir, 'state.json'), JSON.stringify({
    sessions: {
      [sessionId]: { requests }
    }
  }, null, 2));

  const output = runSummary(sessionId, '--all', '--short');
  ok(output.includes('已完成请求：2 条'), 'summary filters its own namespaced command');
  ok(output.includes('**工具窗口耗时时长：** 7 秒（已合并重叠）'), 'summary merges overlapping tool windows');
  ok(output.includes('**非工具窗口时长：** 3 秒'), 'summary calculates non-tool window duration');
  ok(output.includes('Skill：example:planning'), 'summary resolves concrete Skill from historical input summary');
  ok(output.includes('Skill：example:review'), 'summary separates different concrete Skills');
  ok(output.includes('**工具调用时长：** 合计 未知（仅 0/1 次可计算）'), 'legacy unresolved duration is not misreported as tool call duration');
}

function runRecorder(payload) {
  const result = spawnSync(process.execPath, [recorderPath], {
    env: environment,
    input: JSON.stringify(payload),
    encoding: 'utf8'
  });
  if (result.status !== 0) {
    throw new Error(`Recorder failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  const response = JSON.parse(result.stdout);
  assert.equal(response.continue, true);
  assert.equal(response.suppressOutput, true);
}

function runSummary(sessionId, ...args) {
  const result = spawnSync(process.execPath, [
    summaryPath,
    `--conversation=${sessionId}`,
    ...args
  ], {
    env: environment,
    encoding: 'utf8'
  });
  if (result.status !== 0) {
    throw new Error(`Summary failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function ok(condition, message) {
  assert.ok(condition, message);
  results.push(message);
  console.log(`PASS: ${message}`);
}
