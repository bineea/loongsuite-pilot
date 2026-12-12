import type { AgentActivityEntry, JsonValue } from '../types/index.js';
import { absoluteCodePath, groupCodeRepositories, type FileLineCounts } from './code-repositories.js';

type Counts = { added: number; deleted: number; files: number };
type Evidence = { counts?: Counts; reason?: string; fileCounts?: FileLineCounts[] };
const MAX_PATCH_BYTES = 2 * 1024 * 1024;
function object(
  value: JsonValue | undefined,
): Record<string, JsonValue> | undefined {
  if (typeof value === 'string') {
    try {
      return object(JSON.parse(value) as JsonValue);
    } catch {
      return undefined;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : undefined;
}
function physicalLines(text: string): number {
  return text === ''
    ? 0
    : text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length;
}
/** 每个操作共用一百万个 LCS 单元预算；相同首尾先线性裁剪。 */
function changedLines(
  lines: string[],
  budget: { remaining: number },
): Evidence {
  const before = lines
    .filter((line) => line[0] !== '+')
    .map((line) => line.slice(1));
  const after = lines
    .filter((line) => line[0] !== '-')
    .map((line) => line.slice(1));
  let start = 0;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (
    start < beforeEnd &&
    start < afterEnd &&
    before[start] === after[start]
  )
    start++;
  while (
    beforeEnd > start &&
    afterEnd > start &&
    before[beforeEnd - 1] === after[afterEnd - 1]
  ) {
    beforeEnd--;
    afterEnd--;
  }
  const beforeLength = beforeEnd - start;
  const afterLength = afterEnd - start;
  const cells = beforeLength * afterLength;
  if (cells > budget.remaining) return { reason: 'diff_budget_exceeded' };
  budget.remaining -= cells;
  let common = 0;
  if (cells > 0) {
    // 将行内容映射为整数，避免在二次循环中反复比较长字符串。
    const lineIds = new Map<string, number>();
    const idFor = (line: string): number => {
      let id = lineIds.get(line);
      if (id === undefined) {
        id = lineIds.size;
        lineIds.set(line, id);
      }
      return id;
    };
    const beforeIds = before.slice(start, beforeEnd).map(idFor);
    const afterIds = after.slice(start, afterEnd).map(idFor);
    const row = new Uint32Array(afterLength + 1);
    for (const beforeId of beforeIds) {
      let diagonal = 0;
      for (let column = 1; column <= afterLength; column++) {
        const previous = row[column];
        row[column] =
          beforeId === afterIds[column - 1]
            ? diagonal + 1
            : Math.max(row[column], row[column - 1]);
        diagonal = previous;
      }
    }
    common = row[afterLength];
  }
  const added = afterLength - common;
  const deleted = beforeLength - common;
  return { counts: { added, deleted, files: added + deleted > 0 ? 1 : 0 } };
}
function patchCounts(text: string): Evidence {
  if (Buffer.byteLength(text) > MAX_PATCH_BYTES)
    return { reason: 'evidence_too_large' };
  const lines = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const invalid = { reason: 'invalid_patch' };
  if (lines.shift() !== '*** Begin Patch' || lines.pop() !== '*** End Patch')
    return invalid;
  const counts: Counts = { added: 0, deleted: 0, files: 0 };
  const budget = { remaining: 1_000_000 };
  const paths = new Set<string>();
  const fileCounts: FileLineCounts[] = [];
  let index = 0;
  while (index < lines.length) {
    const header = lines[index++].match(
      /^\*\*\* (Add|Update|Delete) File: (.+)$/,
    );
    if (!header || paths.has(header[2])) return invalid;
    paths.add(header[2]);
    if (header[1] === 'Delete') return { reason: 'missing_original_content' };
    const body: string[] = [];
    while (
      index < lines.length &&
      !/^\*\*\* (?:Add|Update|Delete) File: /.test(lines[index])
    )
      body.push(lines[index++]);
    // Add File 同样允许覆盖已有文件；成功输出无法证明历史文件不存在。
    if (header[1] === 'Add') return { reason: 'missing_original_content' };
    // Move to 可能覆盖目标文件，缺少目标原文时无法完整计量。
    if (body[0]?.startsWith('*** Move to: '))
      return { reason: 'missing_original_content' };
    let hunk: string[] = [];
    let hasHunk = false;
    let changed = false;
    const beforeAdded = counts.added, beforeDeleted = counts.deleted;
    const finishHunk = (): Evidence => {
      const evidence = changedLines(hunk, budget);
      if (!evidence.counts) return evidence;
      const delta = evidence.counts;
      counts.added += delta.added;
      counts.deleted += delta.deleted;
      changed ||= delta.files > 0;
      hunk = [];
      return evidence;
    };
    for (const line of body) {
      if (line === '@@' || line.startsWith('@@ ')) {
        const evidence = finishHunk();
        if (!evidence.counts) return evidence;
        hasHunk = true;
      } else if (line === '*** End of File' && hasHunk) continue;
      else if (hasHunk && /^[ +\-]/.test(line)) hunk.push(line);
      else return invalid;
    }
    if (!hasHunk) return invalid;
    const evidence = finishHunk();
    if (!evidence.counts) return evidence;
    if (changed) counts.files++;
    fileCounts.push({ path: header[2], added: counts.added - beforeAdded, deleted: counts.deleted - beforeDeleted, files: changed ? 1 : 0 });
  }
  return paths.size ? { counts, fileCounts } : invalid;
}
function callEvidence(args: JsonValue | undefined): Evidence {
  if (typeof args === 'string' && Buffer.byteLength(args) > MAX_PATCH_BYTES)
    return { reason: 'evidence_too_large' };
  const value = object(args);
  const patch = value?.command ?? value?.patch ?? value?.input ?? args;
  return typeof patch === 'string'
    ? patchCounts(patch)
    : { reason: 'missing_patch' };
}
function nativeEvidence(
  result: Record<string, JsonValue> | undefined,
): Evidence {
  if (result?.type === 'create' && typeof result.content === 'string') {
    if (Buffer.byteLength(result.content) > MAX_PATCH_BYTES)
      return { reason: 'evidence_too_large' };
    return {
      counts: { added: physicalLines(result.content), deleted: 0, files: 1 },
    };
  }
  if (!Array.isArray(result?.structuredPatch))
    return { reason: 'missing_original_content' };
  const counts = { added: 0, deleted: 0, files: 0 };
  const budget = { remaining: 1_000_000 };
  let evidenceBytes = 0;
  for (const hunk of result.structuredPatch) {
    const lines = object(hunk)?.lines;
    if (
      !Array.isArray(lines) ||
      lines.some((line) => typeof line !== 'string' || !/^[ +\-\\]/.test(line))
    )
      return { reason: 'invalid_patch' };
    for (const line of lines as string[])
      evidenceBytes += Buffer.byteLength(line);
    if (evidenceBytes > MAX_PATCH_BYTES)
      return { reason: 'evidence_too_large' };
    const evidence = changedLines(
      (lines as string[]).filter((line) => !line.startsWith('\\')),
      budget,
    );
    if (!evidence.counts) return evidence;
    const delta = evidence.counts;
    counts.added += delta.added;
    counts.deleted += delta.deleted;
    counts.files = Math.max(counts.files, delta.files);
  }
  return { counts };
}

/** 桌面端实际应用后的 unified diff；校验每个 hunk 的长度，拒绝截断证据。 */
function desktopEvidence(result: Record<string, JsonValue> | undefined): Evidence {
  const changes = object(result?.changes);
  if (!changes || Object.keys(changes).length === 0) return { reason: 'missing_patch' };
  if (Buffer.byteLength(JSON.stringify(changes)) > MAX_PATCH_BYTES) return { reason: 'evidence_too_large' };
  const counts: Counts = { added: 0, deleted: 0, files: 0 };
  const budget = { remaining: 1_000_000 };
  const fileCounts: FileLineCounts[] = [];
  for (const [file, value] of Object.entries(changes)) {
    const change = object(value);
    if (change?.type !== 'update' || change.move_path) return { reason: 'missing_original_content' };
    if (typeof change.unified_diff !== 'string') return { reason: 'missing_patch' };
    if (change.unified_diff === '') { fileCounts.push({path:file,added:0,deleted:0,files:0}); continue; }
    const lines = change.unified_diff.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
    let index = 0;
    let changed = false;
    const beforeAdded = counts.added, beforeDeleted = counts.deleted;
    while (index < lines.length) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(lines[index++]);
      if (!header) return { reason: 'invalid_patch' };
      const oldCount = Number(header[2] ?? 1), newCount = Number(header[4] ?? 1);
      if (!Number.isSafeInteger(oldCount) || !Number.isSafeInteger(newCount)) return { reason: 'invalid_patch' };
      const hunk: string[] = [];
      let oldSeen = 0, newSeen = 0;
      while (index < lines.length && !lines[index].startsWith('@@ ')) {
        const line = lines[index++];
        if (line === '\\ No newline at end of file') continue;
        if (!/^[ +\-]/.test(line)) return { reason: 'invalid_patch' };
        if (line[0] !== '+') oldSeen++;
        if (line[0] !== '-') newSeen++;
        hunk.push(line);
      }
      if (oldSeen !== oldCount || newSeen !== newCount) return { reason: 'invalid_patch' };
      const evidence = changedLines(hunk, budget);
      if (!evidence.counts) return evidence;
      counts.added += evidence.counts.added;
      counts.deleted += evidence.counts.deleted;
      changed ||= evidence.counts.files > 0;
    }
    if (changed) counts.files++;
    fileCounts.push({ path: file, added: counts.added - beforeAdded, deleted: counts.deleted - beforeDeleted, files: changed ? 1 : 0 });
  }
  return { counts, fileCounts };
}

const ANTIGRAVITY_SINGLE_EDIT_RE = /^Made \d+ replacements? in (.+?)(?: starting at line \d+)? \(\+(\d+)\/-(\d+) lines?\)\.?$/;
const ANTIGRAVITY_MULTI_EDIT_RE = /^Applied \d+ edits? \(\d+ replacements?\) in (.+?) \(\+(\d+)\/-(\d+) lines?\)\.?$/;

function nonnegativeSafeInt(value: JsonValue | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function stripAntigravityHeader(text: string): string {
  return text.replace(/^Created At:[^\r\n]*\r?\n(?:Completed At:[^\r\n]*\r?\n)?/, '').trim();
}

function antigravityEditEvidence(
  result: Record<string, JsonValue> | undefined,
  text: string,
  fallbackPath?: string,
): Evidence {
  if (result?.source === 'antigravity.edit_file') {
    const added = nonnegativeSafeInt(result.added);
    const deleted = nonnegativeSafeInt(result.deleted);
    if (added !== undefined && deleted !== undefined) {
      const files = added + deleted > 0 ? 1 : 0;
      const filePath = typeof result.path === 'string' && result.path ? result.path : fallbackPath;
      return {
        counts: { added, deleted, files },
        ...(filePath ? { fileCounts: [{ path: filePath, added, deleted, files }] } : {}),
      };
    }
  }
  const body = stripAntigravityHeader(text);
  const match = ANTIGRAVITY_SINGLE_EDIT_RE.exec(body) ?? ANTIGRAVITY_MULTI_EDIT_RE.exec(body);
  if (!match) return { reason: 'missing_patch' };
  const added = Number(match[2]);
  const deleted = Number(match[3]);
  if (!Number.isSafeInteger(added) || !Number.isSafeInteger(deleted) || added < 0 || deleted < 0) {
    return { reason: 'invalid_patch' };
  }
  const files = added + deleted > 0 ? 1 : 0;
  const filePath = match[1] || fallbackPath;
  return {
    counts: { added, deleted, files },
    ...(filePath ? { fileCounts: [{ path: filePath, added, deleted, files }] } : {}),
  };
}

function antigravityWriteEvidence(
  result: Record<string, JsonValue> | undefined,
  fallbackPath?: string,
): Evidence {
  if (result?.source !== 'antigravity.write_file') {
    return nativeEvidence(result);
  }
  const filePath = typeof result.path === 'string' && result.path ? result.path : fallbackPath;
  const mode = result.mode;
  if (mode === 'too_large') return { reason: 'evidence_too_large' };
  if (mode === 'diff_budget_exceeded') return { reason: 'diff_budget_exceeded' };
  if (mode === 'binary') return { reason: 'binary_file' };
  if (mode === 'create') {
    if (typeof result.content === 'string') {
      if (Buffer.byteLength(result.content) > MAX_PATCH_BYTES) {
        return { reason: 'evidence_too_large' };
      }
      const counts = { added: physicalLines(result.content), deleted: 0, files: 1 };
      return {
        counts,
        ...(filePath ? { fileCounts: [{ path: filePath, ...counts }] } : {}),
      };
    }
    const added = nonnegativeSafeInt(result.added);
    if (added !== undefined) {
      const counts = { added, deleted: 0, files: 1 };
      return {
        counts,
        ...(filePath ? { fileCounts: [{ path: filePath, ...counts }] } : {}),
      };
    }
    return { reason: 'missing_original_content' };
  }
  if (mode === 'overwrite' || mode === 'append') {
    const added = nonnegativeSafeInt(result.added);
    const deleted = nonnegativeSafeInt(result.deleted);
    if (added !== undefined && deleted !== undefined) {
      const files = added + deleted > 0 ? 1 : 0;
      const counts = { added, deleted, files };
      return {
        counts,
        ...(filePath ? { fileCounts: [{ path: filePath, ...counts }] } : {}),
      };
    }
  }
  return { reason: 'missing_original_content' };
}

/** 只缓存有界数字证据，结果重放可复用调用；不保留源码或读取工作区文件。 */
export class CodeChangeProcessor {
  private readonly calls = new Map<
    string,
    { name: string; evidence: Evidence; filePath?: string }
  >();
  private readonly fileEvidence = new WeakMap<AgentActivityEntry, FileLineCounts[]>();
  constructor(private readonly maxPendingCalls = 4096) {}

  enrich(entries: AgentActivityEntry[]): void {
    for (const entry of entries) {
      const event = entry['event.name'].replace(/^gen_ai\./, '');
      const id = entry['gen_ai.tool.call.id'];
      const identity = [
        entry['gen_ai.agent.type'],
        entry['gen_ai.session.id'],
        id,
      ];
      const key =
        id &&
        identity.every(
          (value) =>
            typeof value === 'string' &&
            value.length > 0 &&
            value.length <= 2048,
        )
          ? JSON.stringify(identity)
          : undefined;
      if (event === 'tool.call') {
        const name = this.toolName(entry['gen_ai.tool.name']);
        if (key && name.length <= 256) {
          const argumentsValue = object(entry['gen_ai.tool.call.arguments']);
          const filePath = argumentsValue?.Path ?? argumentsValue?.file_path ?? argumentsValue?.filePath ?? argumentsValue?.path;
          const workspace = typeof entry['workspace.path'] === 'string' ? entry['workspace.path'] : undefined;
          const evidence = name === 'apply_patch' ? callEvidence(entry['gen_ai.tool.call.arguments']) : { reason: 'unsupported_tool' };
          if (evidence.fileCounts) evidence.fileCounts = evidence.fileCounts.map(file => ({...file, path:absoluteCodePath(file.path,workspace) ?? ''}));
          this.calls.delete(key);
          this.calls.set(key, {
            name,
            evidence,
            filePath: typeof filePath === 'string' ? absoluteCodePath(filePath,workspace) : undefined,
          });
          while (this.calls.size > Math.max(0, this.maxPendingCalls))
            this.calls.delete(this.calls.keys().next().value!);
        }
        continue;
      }
      if (event !== 'tool.result') continue;
      const call = key ? this.calls.get(key) : undefined;
      const name = this.toolName(entry['gen_ai.tool.name'] ?? call?.name);
      const payload = entry['gen_ai.tool.call.result'];
      const result = object(payload);
      if (name === 'codex_file_change') {
        // 原始 diff 只用于内存计量，持久化输出保留来源和数字，不复制用户源码。
        entry['gen_ai.tool.call.result'] = { source: 'codex.item_completed.FileChange' };
      } else if (name === 'edit_file' && result?.source === 'antigravity.edit_file') {
        entry['gen_ai.tool.call.result'] = { source: 'antigravity.edit_file' };
      } else if (name === 'write_file' && result?.source === 'antigravity.write_file') {
        entry['gen_ai.tool.call.result'] = {
          source: 'antigravity.write_file',
          ...(typeof result.mode === 'string' ? { mode: result.mode } : {}),
        };
      }
      const text =
        typeof result?.output === 'string'
          ? result.output
          : typeof payload === 'string'
            ? payload
            : '';
      delete entry['gen_ai.code.lines_added'];
      delete entry['gen_ai.code.lines_deleted'];
      delete entry['gen_ai.code.files_changed'];
      delete entry['gen_ai.code.change_reason'];
      delete entry['gen_ai.code.repositories'];
      this.fileEvidence.delete(entry);
      if (
        /^(read|read_file|readfile|glob|grep|search|list_directory|ls|web_search|tool_search|update_focus|update_steps|manage_task|send_message|define_subagent|invoke_subagent|manage_subagents|schedule|ask_question|search_web|search_marketplace|list_plugin_accounts|swarm|run_workflow)$/.test(
          name,
        )
      ) {
        this.status(entry, 'not_applicable');
        continue;
      }
      const exitCode = result?.exit_code ?? object(result?.metadata)?.exit_code;
      const failed =
        /^(failure|failed|error|cancelled|canceled)$/.test(
          entry['tool.result.status'] ?? '',
        ) ||
        !!entry['error.type'] ||
        result?.is_error === true ||
        result?.success === false ||
        (typeof exitCode === 'number' && exitCode !== 0) ||
        (name === 'apply_patch' &&
          /(?:^|\n)(?:Error:|apply_patch verification failed|Failed to)/i.test(
            text,
          ));
      if (failed) {
        this.status(entry, 'failed', 'tool_failed');
        continue;
      }
      let evidence: Evidence = {
        reason: call ? 'unsupported_tool' : 'missing_call',
      };
      if (name === 'codex_file_change') {
        evidence = entry['tool.result.status'] === 'success'
          ? desktopEvidence(result) : { reason: 'missing_success_evidence' };
      } else if (name === 'apply_patch') {
        evidence = /^Success\. Updated the following files:\r?\n/m.test(text)
          ? (call?.evidence ?? { reason: 'missing_call' })
          : { reason: 'missing_success_evidence' };
      } else if (name === 'edit_file') {
        const success =
          entry['tool.result.status'] === 'success' || result?.success === true;
        evidence = success
          ? antigravityEditEvidence(result, text, call?.filePath)
          : { reason: 'missing_success_evidence' };
      } else if (name === 'write_file') {
        const success =
          entry['tool.result.status'] === 'success' || result?.success === true;
        evidence = success
          ? antigravityWriteEvidence(result, call?.filePath)
          : { reason: 'missing_success_evidence' };
      } else if (
        name === 'edit' ||
        name === 'write' ||
        (typeof result?.filePath === 'string' &&
          result?.structuredPatch !== undefined)
      ) {
        const success =
          entry['tool.result.status'] === 'success' || result?.success === true;
        evidence = success
          ? nativeEvidence(result)
          : { reason: 'missing_success_evidence' };
      }
      if (evidence.counts) {
        this.status(entry, 'measured');
        entry['gen_ai.code.lines_added'] = evidence.counts.added;
        entry['gen_ai.code.lines_deleted'] = evidence.counts.deleted;
        entry['gen_ai.code.files_changed'] = evidence.counts.files;
        const nativePath = result?.filePath ?? result?.file_path ?? call?.filePath;
        const files = evidence.fileCounts ?? (typeof nativePath === 'string' ? [{ path: nativePath, ...evidence.counts }] : []);
        this.fileEvidence.set(entry, files);
      } else this.status(entry, 'unmeasured', evidence.reason);
    }
  }
  /** 路径仅在计量与 Git 归属阶段存活；持久化事件只增加仓库身份和数字分项。 */
  async enrichRepositories(entries: AgentActivityEntry[]): Promise<void> {
    for (const entry of entries) {
      const files = this.fileEvidence.get(entry);
      if (!files?.length || files.length > 512) continue;
      try {
        entry['gen_ai.code.repositories'] = await groupCodeRepositories(files, typeof entry['workspace.path'] === 'string' ? entry['workspace.path'] : undefined);
      } catch { /* 解析失败不影响总计，汇总层将其归入未知仓库。 */ }
      finally { this.fileEvidence.delete(entry); }
    }
  }
  private toolName(name: string | undefined): string {
    return (name ?? '').split('.').pop()!.toLowerCase();
  }
  private status(
    entry: AgentActivityEntry,
    status: string,
    reason?: string,
  ): void {
    entry['gen_ai.code.change_status'] = status;
    if (reason) entry['gen_ai.code.change_reason'] = reason;
  }
}
