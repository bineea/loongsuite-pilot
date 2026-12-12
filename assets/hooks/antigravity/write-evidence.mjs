// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

/**
 * write-evidence.mjs — Antigravity PreToolUse `write_file` 写前差异证据缓冲。
 *
 * Antigravity 的 `write_file` 在 Overwrite=true 时无论新建还是覆盖已有文件，
 * transcript 结果均固定为 "Created file."，无法事后区分新建与覆盖，也缺少旧文件内容。
 * 本模块在 PreToolUse 阶段（实际写盘之前）于内存中完成存在性判定或行级 LCS 差异计算，
 * 仅落盘有界数值证据（不保存源码原文或目标内容），待采集器消费对应 transcript 步骤后删除。
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_EVIDENCE_BYTES = 2 * 1024 * 1024;
export const MAX_DIFF_CELLS = 1_000_000;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const MAX_BUFFER_FILES = 4096;
const MAX_ID_LENGTH = 2048;

function safeId(value) {
  const base = path.basename(String(value));
  const safe = base.replace(/[^a-zA-Z0-9_-]/g, '_');
  return safe || 'unknown';
}

export function normalizeToolName(name) {
  if (typeof name !== 'string') return '';
  return name.split(/[:.]/).pop().toLowerCase();
}

export function detectAntigravityProduct(payload) {
  if (!payload || typeof payload !== 'object') return undefined;
  const candidates = [payload.transcriptPath, payload.artifactDirectoryPath];
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw) continue;
    if (/(?:^|[\\/])antigravity-cli(?:[\\/]|$)/i.test(raw)) return 'antigravity-cli';
    if (/(?:^|[\\/])antigravity(?:[\\/]|$)/i.test(raw)) return 'antigravity';
  }
  return undefined;
}

export function splitPhysicalLines(text) {
  if (text === '') return [];
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
}

export function physicalLines(text) {
  return splitPhysicalLines(text).length;
}

export function diffTextLines(beforeText, afterText) {
  const before = splitPhysicalLines(beforeText);
  const after = splitPhysicalLines(afterText);
  let start = 0;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (start < beforeEnd && start < afterEnd && before[start] === after[start]) start++;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd--;
    afterEnd--;
  }
  const beforeLength = beforeEnd - start;
  const afterLength = afterEnd - start;
  const cells = beforeLength * afterLength;
  if (cells > MAX_DIFF_CELLS) return { reason: 'diff_budget_exceeded' };

  let common = 0;
  if (cells > 0) {
    const lineIds = new Map();
    const idFor = (line) => {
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
      for (let col = 1; col <= afterLength; col++) {
        const previous = row[col];
        row[col] = beforeId === afterIds[col - 1]
          ? diagonal + 1
          : Math.max(row[col], row[col - 1]);
        diagonal = previous;
      }
    }
    common = row[afterLength];
  }

  const added = afterLength - common;
  const deleted = beforeLength - common;
  return { added, deleted, files: added + deleted > 0 ? 1 : 0 };
}

export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function resolveTargetPath(rawPath, cwd) {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('\0') || rawPath.length > 32768) {
    return undefined;
  }
  if (path.isAbsolute(rawPath)) return path.normalize(rawPath);
  if (typeof cwd === 'string' && cwd && path.isAbsolute(cwd)) {
    return path.resolve(cwd, rawPath);
  }
  return undefined;
}

/**
 * 在 write_file 执行前计算有界数值差异证据。不保留源码内容。
 */
export function computeWriteEvidence(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const toolCall = payload.toolCall;
  if (!toolCall || typeof toolCall !== 'object') return undefined;
  if (normalizeToolName(toolCall.name) !== 'write_file') return undefined;

  const args = toolCall.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  const content = args.Content ?? args.content;
  const rawPath = args.Path ?? args.path;
  if (typeof content !== 'string' || typeof rawPath !== 'string') return undefined;

  const targetPath = resolveTargetPath(rawPath, payload.cwd);
  if (!targetPath) return undefined;

  const overwrite = args.Overwrite === true || args.overwrite === true;
  const append = args.Append === true || args.append === true;
  const stepIdx = typeof payload.stepIdx === 'number' && Number.isSafeInteger(payload.stepIdx) && payload.stepIdx >= 0
    ? payload.stepIdx
    : undefined;
  const toolCallId = typeof toolCall.id === 'string' && toolCall.id.length <= MAX_ID_LENGTH
    ? toolCall.id
    : undefined;
  const contentSha256 = sha256Hex(content);
  const base = {
    version: 1,
    path: targetPath,
    contentSha256,
    overwrite,
    append,
    ...(stepIdx !== undefined ? { stepIdx } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    recordedAt: Date.now(),
  };

  if (Buffer.byteLength(content, 'utf8') > MAX_EVIDENCE_BYTES) {
    return { ...base, mode: 'too_large' };
  }

  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        ...base,
        mode: 'create',
        added: physicalLines(content),
        deleted: 0,
        files: 1,
      };
    }
    return undefined;
  }

  if (!stat.isFile()) return undefined;
  if (!overwrite && !append) {
    // Non-overwrite write_file against an existing file will fail; no positive evidence needed.
    return undefined;
  }
  if (stat.size > MAX_EVIDENCE_BYTES) {
    return { ...base, mode: 'too_large' };
  }

  let beforeBuf;
  try {
    beforeBuf = fs.readFileSync(targetPath);
  } catch {
    return undefined;
  }
  if (beforeBuf.includes(0)) {
    return { ...base, mode: 'binary' };
  }

  const beforeText = beforeBuf.toString('utf8');
  const afterText = append ? `${beforeText}${content}` : content;
  const diff = diffTextLines(beforeText, afterText);
  if (diff.reason) {
    return { ...base, mode: diff.reason };
  }
  return {
    ...base,
    mode: append ? 'append' : 'overwrite',
    added: diff.added,
    deleted: diff.deleted,
    files: diff.files,
  };
}

export function writeEvidenceSessionDir(dataDir, product, sessionId) {
  return path.join(dataDir, 'state', product, 'write-evidence', safeId(sessionId));
}

export function appendWriteEvidence(dataDir, product, sessionId, evidence) {
  if (!dataDir || (product !== 'antigravity' && product !== 'antigravity-cli')) return false;
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > MAX_ID_LENGTH) return false;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return false;

  try {
    const serialized = JSON.stringify(evidence);
    const serializedBytes = Buffer.byteLength(serialized, 'utf8');
    if (serializedBytes > 64 * 1024) return false;

    const dir = writeEvidenceSessionDir(dataDir, product, sessionId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const files = fs.readdirSync(dir);
    if (files.length >= MAX_BUFFER_FILES) return false;
    let total = 0;
    for (const name of files) {
      try { total += fs.statSync(path.join(dir, name)).size; } catch {}
    }
    if (total + serializedBytes > MAX_BUFFER_BYTES) return false;

    const stepPart = typeof evidence.stepIdx === 'number' ? String(evidence.stepIdx) : 'na';
    const sha8 = typeof evidence.contentSha256 === 'string' ? evidence.contentSha256.slice(0, 8) : '00000000';
    const nonce = randomBytes(4).toString('hex');
    const filePath = path.join(dir, `step-${stepPart}-${sha8}-${nonce}.json`);
    fs.writeFileSync(filePath, serialized, {
      encoding: 'utf-8',
      flag: 'wx',
      mode: 0o600,
    });
    return true;
  } catch {
    return false;
  }
}

export function reapWriteEvidence(dataDir, product, maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  if (!dataDir || (product !== 'antigravity' && product !== 'antigravity-cli')) return;
  const root = path.join(dataDir, 'state', product, 'write-evidence');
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
      // Ignore corrupt/disappeared entries.
    }
  }
}
