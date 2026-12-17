import { createHash } from 'node:crypto';
import type { AgentActivityEntry, JsonValue } from '../../types/index.js';
import { buildAgentActivityEntry } from '../../normalization/entry-builder.js';
import type { AntigravityWriteEvidenceMatch } from './antigravity-write-evidence-store.js';

export interface AntigravityRawLine {
  startOffset: number;
  endOffset: number;
  record: Record<string, unknown>;
}

export interface AntigravityToolCallRecord {
  name: string;
  args?: Record<string, unknown>;
}

export interface AntigravityParsedReceipt {
  path: string;
  added: number;
  deleted: number;
  files: number;
}

export interface AntigravityChunkParseOptions {
  agentType: 'antigravity' | 'antigravity-cli';
  sessionId: string;
  workspacePath?: string;
  todayStartMs: number;
  cutoffMs: number;
  nowMs?: number;
  matchWriteEvidence?: (query: {
    stepIdx: number;
    path: string;
    contentSha256: string;
    createdAtMs: number;
  }) => AntigravityWriteEvidenceMatch | undefined;
}

export interface AntigravityChunkParseResult {
  entries: AgentActivityEntry[];
  nextOffset: number;
  consumedEvidenceFiles: string[];
}

const SINGLE_EDIT_RE = /^Made \d+ replacements? in (.+?)(?: starting at line \d+)? \(\+(\d+)\/-(\d+) lines?\)\.?$/;
const MULTI_EDIT_RE = /^Applied \d+ edits? \(\d+ replacements?\) in (.+?) \(\+(\d+)\/-(\d+) lines?\)\.?$/;
const CREATED_AT_RE = /^Created At:\s*([^\r\n]+)\r?\n?/;
const COMPLETED_AT_RE = /^Completed At:\s*([^\r\n]+)\r?\n?/;

export function normalizeAntigravityToolName(name: unknown): string {
  if (typeof name !== 'string') return '';
  return name.split(/[:.]/).pop()!.toLowerCase();
}

export function inferAntigravityProvider(model: unknown): string {
  if (typeof model !== 'string' || !model) return 'gcp.gen_ai';
  if (/claude/i.test(model)) return 'anthropic';
  if (/gemini/i.test(model)) return 'gcp.gemini';
  if (/^(gpt|o1|o3|o4)/i.test(model)) return 'openai';
  return 'gcp.gen_ai';
}

export function stripAntigravityStepHeader(content: unknown): {
  createdAtMs?: number;
  completedAtMs?: number;
  body: string;
} {
  if (typeof content !== 'string') return { body: '' };
  let rest = content;
  let createdAtMs: number | undefined;
  let completedAtMs: number | undefined;

  const createdMatch = CREATED_AT_RE.exec(rest);
  if (createdMatch) {
    const parsed = Date.parse(createdMatch[1].trim());
    if (Number.isFinite(parsed) && parsed > 0) createdAtMs = parsed;
    rest = rest.slice(createdMatch[0].length);
  }
  const completedMatch = COMPLETED_AT_RE.exec(rest);
  if (completedMatch) {
    const parsed = Date.parse(completedMatch[1].trim());
    if (Number.isFinite(parsed) && parsed > 0) completedAtMs = parsed;
    rest = rest.slice(completedMatch[0].length);
  }
  return { createdAtMs, completedAtMs, body: rest.trim() };
}

export function parseAntigravityEditReceipt(body: string): AntigravityParsedReceipt | null {
  const match = SINGLE_EDIT_RE.exec(body) ?? MULTI_EDIT_RE.exec(body);
  if (!match) return null;
  const added = Number(match[2]);
  const deleted = Number(match[3]);
  if (!Number.isSafeInteger(added) || !Number.isSafeInteger(deleted) || added < 0 || deleted < 0) {
    return null;
  }
  return {
    path: match[1],
    added,
    deleted,
    files: added + deleted > 0 ? 1 : 0,
  };
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function nonnegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function deterministicEventId(parts: Array<string | number>): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseToolCalls(raw: unknown): AntigravityToolCallRecord[] {
  if (!Array.isArray(raw)) return [];
  const calls: AntigravityToolCallRecord[] = [];
  for (const item of raw) {
    if (!isObject(item) || typeof item.name !== 'string' || !item.name) continue;
    calls.push({
      name: item.name,
      args: isObject(item.args) ? item.args : undefined,
    });
  }
  return calls;
}

function mapStepStatus(status: unknown, error: unknown): 'success' | 'error' | 'running' {
  const normalized = String(status ?? '').toUpperCase();
  if (error !== undefined && error !== null && String(error).length > 0) return 'error';
  if (normalized === 'ERROR' || normalized === 'CANCELED' || normalized === 'CANCELLED' || normalized === 'INVALID') {
    return 'error';
  }
  if (normalized === 'RUNNING') return 'running';
  return 'success';
}

function extractWriteToolResult(
  args: Record<string, unknown> | undefined,
  body: string,
  status: 'success' | 'error' | 'running',
  stepIdx: number,
  createdAtMs: number,
  opts: AntigravityChunkParseOptions,
  consumedEvidenceFiles: string[],
): JsonValue {
  const rawPath = typeof args?.Path === 'string'
    ? args.Path
    : typeof args?.path === 'string'
      ? args.path
      : undefined;
  const content = typeof args?.Content === 'string'
    ? args.Content
    : typeof args?.content === 'string'
      ? args.content
      : undefined;
  const overwrite = args?.Overwrite === true || args?.overwrite === true;
  const append = args?.Append === true || args?.append === true;

  if (status !== 'success') {
    return { source: 'antigravity.write_file', mode: 'failed' };
  }

  if (!overwrite && !append && body === 'Created file.' && typeof content === 'string') {
    return {
      source: 'antigravity.write_file',
      mode: 'create',
      ...(rawPath ? { path: rawPath } : {}),
      content,
    };
  }

  if (rawPath && typeof content === 'string' && opts.matchWriteEvidence) {
    const matched = opts.matchWriteEvidence({
      stepIdx,
      path: rawPath,
      contentSha256: sha256Hex(content),
      createdAtMs,
    });
    if (matched) {
      consumedEvidenceFiles.push(matched.filePath);
      const ev = matched.evidence;
      if (ev.mode === 'too_large' || ev.mode === 'diff_budget_exceeded' || ev.mode === 'binary') {
        return { source: 'antigravity.write_file', mode: ev.mode, path: rawPath };
      }
      if (
        (ev.mode === 'create' || ev.mode === 'overwrite' || ev.mode === 'append')
        && typeof ev.added === 'number'
        && typeof ev.deleted === 'number'
      ) {
        return {
          source: 'antigravity.write_file',
          mode: ev.mode,
          path: rawPath,
          added: ev.added,
          deleted: ev.deleted,
        };
      }
    }
  }

  return {
    source: 'antigravity.write_file',
    mode: 'unmeasured',
    ...(rawPath ? { path: rawPath } : {}),
  };
}

/**
 * 增量解析 Antigravity transcript_full.jsonl 的一段完整记录。
 *
 * 约定：
 * - PLANNER_RESPONSE 的 tool_calls 按顺序 1-to-1 对应其后的 GENERIC 步骤
 *   （跳过 SYSTEM_MESSAGE / CHECKPOINT / ERROR_MESSAGE）。
 * - 若文件末尾的 PLANNER_RESPONSE 尚有工具未落盘 GENERIC 且后续无新的
 *   PLANNER_RESPONSE / USER_INPUT，则保留游标停在该 PLANNER_RESPONSE 起始偏移，
 *   待下轮补齐后再整体输出。
 * - 今日及之后的步骤输出完整遥测（llm.request/response + tool.call/result）；
 *   今日之前、200 天窗口内的历史步骤仅回补 edit_file/write_file 的 tool.result
 *   （按原始编辑时间归档），避免把历史 Token 混入今日看板。
 */
export function parseAntigravityChunk(
  lines: AntigravityRawLine[],
  opts: AntigravityChunkParseOptions,
): AntigravityChunkParseResult {
  const entries: AgentActivityEntry[] = [];
  const consumedEvidenceFiles: string[] = [];
  const nowMs = opts.nowMs ?? Date.now();
  const maxFutureMs = nowMs + 60_000;
  let nextOffset = lines.length > 0 ? lines[0].startOffset : 0;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const rec = line.record;
    const type = String(rec.type ?? '');

    if (type !== 'PLANNER_RESPONSE') {
      nextOffset = line.endOffset;
      i++;
      continue;
    }

    const toolCalls = parseToolCalls(rec.tool_calls);
    const plannerStepIndex = nonnegativeInt(rec.step_index) ?? i;
    const plannerTs = parseTimestampMs(rec.created_at);
    const model = typeof rec.model === 'string' && rec.model ? rec.model : undefined;
    const provider = inferAntigravityProvider(model);

    if (toolCalls.length === 0) {
      if (plannerTs !== undefined && plannerTs >= opts.todayStartMs && plannerTs <= maxFutureMs) {
        emitLlmStep(entries, opts, rec, plannerStepIndex, line.startOffset, plannerTs, model, provider);
      }
      nextOffset = line.endOffset;
      i++;
      continue;
    }

    const generics: AntigravityRawLine[] = [];
    let j = i + 1;
    let sawNextTurnBoundary = false;
    while (j < lines.length && generics.length < toolCalls.length) {
      const nextType = String(lines[j].record.type ?? '');
      if (nextType === 'PLANNER_RESPONSE' || nextType === 'USER_INPUT') {
        sawNextTurnBoundary = true;
        break;
      }
      if (nextType === 'GENERIC') {
        generics.push(lines[j]);
      }
      j++;
    }

    if (generics.length < toolCalls.length && !sawNextTurnBoundary) {
      // Tool batch still executing; hold cursor before PLANNER_RESPONSE.
      return { entries, nextOffset: line.startOffset, consumedEvidenceFiles };
    }

    const batchTimestamp = plannerTs
      ?? parseTimestampMs(generics[0]?.record.created_at);
    const isTodayOrLive = batchTimestamp !== undefined
      && batchTimestamp >= opts.todayStartMs
      && batchTimestamp <= maxFutureMs;

    if (isTodayOrLive && batchTimestamp !== undefined) {
      emitLlmStep(entries, opts, rec, plannerStepIndex, line.startOffset, batchTimestamp, model, provider);
    }

    const pairCount = Math.min(toolCalls.length, generics.length);
    for (let k = 0; k < pairCount; k++) {
      const tc = toolCalls[k];
      const grLine = generics[k];
      const gr = grLine.record;
      const toolName = normalizeAntigravityToolName(tc.name);
      if (!toolName) continue;

      const stepIdx = nonnegativeInt(gr.step_index) ?? (plannerStepIndex + k + 1);
      const header = stripAntigravityStepHeader(gr.content);
      const createdAtMs = header.createdAtMs ?? parseTimestampMs(gr.created_at) ?? batchTimestamp;
      const completedAtMs = header.completedAtMs ?? parseTimestampMs(gr.created_at) ?? createdAtMs;
      if (completedAtMs === undefined || completedAtMs < opts.cutoffMs || completedAtMs > maxFutureMs) {
        continue;
      }

      const isCodeTool = toolName === 'edit_file' || toolName === 'write_file';
      const stepIsToday = completedAtMs >= opts.todayStartMs;
      if (!stepIsToday && !isCodeTool) {
        continue;
      }

      const status = mapStepStatus(gr.status, gr.error);
      const callId = `step-${stepIdx}@${grLine.startOffset}`;
      const stepId = `${opts.sessionId}:step-${plannerStepIndex}@${line.startOffset}`;
      const durationMs =
        createdAtMs !== undefined && completedAtMs > createdAtMs
          ? completedAtMs - createdAtMs
          : undefined;

      if (stepIsToday) {
        const safeArgs: Record<string, JsonValue> = {};
        if (tc.args) {
          const rawPath = tc.args.Path ?? tc.args.path;
          if (typeof rawPath === 'string') safeArgs.Path = rawPath;
          if (toolName === 'write_file') {
            if (typeof tc.args.Overwrite === 'boolean') safeArgs.Overwrite = tc.args.Overwrite;
            if (typeof tc.args.Append === 'boolean') safeArgs.Append = tc.args.Append;
          }
        }
        entries.push(buildAgentActivityEntry({
          timestamp: createdAtMs ?? completedAtMs,
          'event.id': deterministicEventId([opts.agentType, opts.sessionId, callId, 'tool.call']),
          'event.name': 'tool.call',
          'gen_ai.agent.type': opts.agentType,
          'gen_ai.session.id': opts.sessionId,
          'gen_ai.step.id': stepId,
          'gen_ai.provider.name': provider,
          ...(model ? { 'gen_ai.request.model': model } : {}),
          ...(opts.workspacePath ? { 'workspace.path': opts.workspacePath } : {}),
          'gen_ai.tool.name': toolName,
          'gen_ai.tool.call.id': callId,
          ...(Object.keys(safeArgs).length > 0 ? { 'gen_ai.tool.call.arguments': safeArgs } : {}),
        }));
      }

      let resultPayload: JsonValue | undefined;
      if (toolName === 'edit_file') {
        const parsedReceipt = status === 'success' ? parseAntigravityEditReceipt(header.body) : null;
        resultPayload = parsedReceipt
          ? {
              source: 'antigravity.edit_file',
              path: parsedReceipt.path,
              added: parsedReceipt.added,
              deleted: parsedReceipt.deleted,
            }
          : header.body;
      } else if (toolName === 'write_file') {
        resultPayload = extractWriteToolResult(
          tc.args,
          header.body,
          status,
          stepIdx,
          createdAtMs ?? completedAtMs,
          opts,
          consumedEvidenceFiles,
        );
      }

      const errorText = typeof gr.error === 'string' && gr.error ? gr.error : undefined;
      entries.push(buildAgentActivityEntry({
        timestamp: completedAtMs,
        'event.id': deterministicEventId([opts.agentType, opts.sessionId, callId, 'tool.result']),
        'event.name': 'tool.result',
        'gen_ai.agent.type': opts.agentType,
        'gen_ai.session.id': opts.sessionId,
        'gen_ai.step.id': stepId,
        'gen_ai.provider.name': provider,
        ...(model ? { 'gen_ai.request.model': model } : {}),
        ...(opts.workspacePath ? { 'workspace.path': opts.workspacePath } : {}),
        'gen_ai.tool.name': toolName,
        'gen_ai.tool.call.id': callId,
        'tool.result.status': status === 'error' ? 'error' : 'success',
        ...(durationMs !== undefined ? { 'gen_ai.tool.call.duration': durationMs } : {}),
        ...(resultPayload !== undefined ? { 'gen_ai.tool.call.result': resultPayload } : {}),
        ...(status === 'error' ? { 'error.type': 'tool_error' } : {}),
        ...(status === 'error' && errorText ? { 'error.message': errorText.slice(0, 512) } : {}),
      }));
    }

    const lastConsumed = generics.length > 0 ? generics[generics.length - 1] : line;
    nextOffset = lastConsumed.endOffset;
    i = generics.length > 0 ? j : i + 1;
  }

  return { entries, nextOffset, consumedEvidenceFiles };
}

function emitLlmStep(
  entries: AgentActivityEntry[],
  opts: AntigravityChunkParseOptions,
  rec: Record<string, unknown>,
  plannerStepIndex: number,
  startOffset: number,
  timestampMs: number,
  model: string | undefined,
  provider: string,
): void {
  const inputTokens = nonnegativeInt(rec.input_tokens);
  const outputTokens = nonnegativeInt(rec.output_tokens);
  const cacheReadTokens = nonnegativeInt(rec.cache_read_tokens);
  if (inputTokens === undefined && outputTokens === undefined && !model) return;

  const totalTokens = (inputTokens ?? 0) + (outputTokens ?? 0);
  const stepId = `${opts.sessionId}:step-${plannerStepIndex}@${startOffset}`;
  const finishReason = String(rec.status ?? '').toUpperCase() === 'CANCELED'
    ? 'cancelled'
    : String(rec.status ?? '').toUpperCase() === 'ERROR'
      ? 'error'
      : Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0
        ? 'tool_calls'
        : 'stop';

  entries.push(buildAgentActivityEntry({
    timestamp: timestampMs,
    'event.id': deterministicEventId([opts.agentType, opts.sessionId, stepId, 'llm.request']),
    'event.name': 'llm.request',
    'gen_ai.agent.type': opts.agentType,
    'gen_ai.session.id': opts.sessionId,
    'gen_ai.step.id': stepId,
    'gen_ai.provider.name': provider,
    ...(model ? { 'gen_ai.request.model': model } : {}),
    ...(opts.workspacePath ? { 'workspace.path': opts.workspacePath } : {}),
  }));

  entries.push(buildAgentActivityEntry({
    timestamp: timestampMs,
    'event.id': deterministicEventId([opts.agentType, opts.sessionId, stepId, 'llm.response']),
    'event.name': 'llm.response',
    'gen_ai.agent.type': opts.agentType,
    'gen_ai.session.id': opts.sessionId,
    'gen_ai.step.id': stepId,
    'gen_ai.provider.name': provider,
    ...(model ? { 'gen_ai.request.model': model, 'gen_ai.response.model': model } : {}),
    'gen_ai.response.finish_reasons': [finishReason],
    ...(inputTokens !== undefined ? { 'gen_ai.usage.input_tokens': inputTokens } : {}),
    ...(outputTokens !== undefined ? { 'gen_ai.usage.output_tokens': outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { 'gen_ai.usage.cache_read.input_tokens': cacheReadTokens } : {}),
    ...(inputTokens !== undefined || outputTokens !== undefined ? { 'gen_ai.usage.total_tokens': totalTokens } : {}),
    ...(opts.workspacePath ? { 'workspace.path': opts.workspacePath } : {}),
  }));
}
