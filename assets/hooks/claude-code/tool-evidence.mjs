// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

/**
 * tool-evidence.mjs — PostToolUse 原生编辑证据缓冲。
 *
 * Claude Desktop 的子 Agent transcript 不回传 `toolUseResult`，但 PostToolUse
 * hook 的 `tool_response` 携带同一套原生编辑结果（structuredPatch / 创建内容）。
 * 这里按 session + tool_use_id 暂存有界证据，Stop 构建 tool.result 时只在
 * transcript 缺少差异时使用；消费后立即删除，不保留源码快照。
 *
 * 一条证据一个文件：`wx` 写入保证重复事件不覆盖首次结果，消费即 unlink，
 * 与后台子 Agent 并发的 Stop 不会互相重写丢失。
 */

import fs from 'node:fs';
import path from 'node:path';

const MAX_EVIDENCE_BYTES = 2 * 1024 * 1024;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const MAX_BUFFER_FILES = 4096;
const MAX_ID_LENGTH = 2048;

const EDIT_TOOLS = new Set(['edit', 'multiedit', 'write']);

function safeId(value) {
  const base = path.basename(String(value));
  const safe = base.replace(/[^a-zA-Z0-9_-]/g, '_');
  return safe || 'unknown';
}

function evidenceDir(dataDir, sessionId) {
  return path.join(dataDir, 'state', 'claude-code', 'tool-evidence', safeId(sessionId));
}

function evidenceFile(dataDir, sessionId, toolUseId) {
  return path.join(evidenceDir(dataDir, sessionId), `${safeId(toolUseId)}.json`);
}

function byteSize(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

/** 只保留计量需要的字段；其他原生字段（原文、用户修改等）不落盘。 */
function normalizedPatch(patch) {
  if (!Array.isArray(patch)) return undefined;
  const hunks = [];
  for (const hunk of patch) {
    const lines = hunk && typeof hunk === 'object' ? hunk.lines : undefined;
    if (!Array.isArray(lines) || lines.some((line) => typeof line !== 'string')) return undefined;
    hunks.push({ lines });
  }
  return hunks;
}

/**
 * 从 PostToolUse 的 tool_response 提取可测量证据。
 * 与 transcript 的 toolUseResult 使用相同结构；无法确认差异时返回 undefined。
 */
export function extractEditEvidence(toolName, response) {
  if (typeof toolName !== 'string' || !EDIT_TOOLS.has(toolName.toLowerCase())) return undefined;
  if (!response || typeof response !== 'object' || Array.isArray(response)) return undefined;

  const filePath = typeof response.filePath === 'string'
    ? response.filePath
    : typeof response.file_path === 'string'
      ? response.file_path
      : undefined;
  const base = filePath ? { filePath } : {};

  if (response.type === 'create' && typeof response.content === 'string') {
    const evidence = { ...base, type: 'create', content: response.content };
    return byteSize(evidence) > MAX_EVIDENCE_BYTES ? undefined : evidence;
  }
  if (Array.isArray(response.structuredPatch)) {
    const structuredPatch = normalizedPatch(response.structuredPatch);
    if (!structuredPatch) return undefined;
    const evidence = { ...base, structuredPatch };
    return byteSize(evidence) > MAX_EVIDENCE_BYTES ? undefined : evidence;
  }
  return undefined;
}

/** 追加一条证据；重复 tool_use_id 保留首次结果。返回是否写入。 */
export function appendToolEvidence(dataDir, { sessionId, toolUseId, evidence }) {
  if (!dataDir || typeof sessionId !== 'string' || !sessionId) return false;
  if (typeof toolUseId !== 'string' || !toolUseId || toolUseId.length > MAX_ID_LENGTH) return false;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return false;
  if (byteSize(evidence) > MAX_EVIDENCE_BYTES) return false;

  try {
    const dir = evidenceDir(dataDir, sessionId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const files = fs.readdirSync(dir);
    if (files.length >= MAX_BUFFER_FILES) return false;
    let total = 0;
    for (const name of files) {
      try { total += fs.statSync(path.join(dir, name)).size; } catch {}
    }
    if (total + byteSize(evidence) > MAX_BUFFER_BYTES) return false;

    fs.writeFileSync(evidenceFile(dataDir, sessionId, toolUseId), JSON.stringify(evidence), {
      encoding: 'utf-8',
      flag: 'wx',
      mode: 0o600,
    });
    return true;
  } catch {
    // EEXIST 表示重复事件；其他错误按 fail-open 丢弃本条证据。
    return false;
  }
}

/** 读取一个 session 的全部证据；同一 id 以首次写入为准。 */
export function loadToolEvidence(dataDir, sessionId) {
  const result = new Map();
  if (!dataDir || typeof sessionId !== 'string' || !sessionId) return result;
  const dir = evidenceDir(dataDir, sessionId);
  let names;
  try { names = fs.readdirSync(dir); } catch { return result; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    if (result.has(id)) continue;
    try {
      const value = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf-8'));
      if (value && typeof value === 'object' && !Array.isArray(value)) result.set(id, value);
    } catch {
      // 半写或损坏的单条证据不影响其他编辑。
    }
  }
  return result;
}

/** 删除已渲染的条目；目录清空后移除，避免证据长期滞留。 */
export function consumeToolEvidence(dataDir, sessionId, toolUseIds) {
  if (!dataDir || typeof sessionId !== 'string' || !sessionId) return;
  if (!toolUseIds || typeof toolUseIds[Symbol.iterator] !== 'function') return;
  const dir = evidenceDir(dataDir, sessionId);
  for (const id of toolUseIds) {
    if (typeof id !== 'string' || !id) continue;
    try { fs.unlinkSync(evidenceFile(dataDir, sessionId, id)); } catch {}
  }
  try {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {}
}

/** 会话异常退出时 Stop 不会消费证据；按目录最后写入时间回收，限制源码片段滞留。 */
export function reapToolEvidence(dataDir, maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  if (!dataDir) return;
  const root = path.join(dataDir, 'state', 'claude-code', 'tool-evidence');
  let names;
  try { names = fs.readdirSync(root); } catch { return; }
  const now = Date.now();
  for (const name of names) {
    const dir = path.join(root, name);
    try {
      const stat = fs.statSync(dir);
      if (!stat.isDirectory() || now - stat.mtimeMs <= maxAgeMs) continue;
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 单个损坏目录不影响其他会话。
    }
  }
}
