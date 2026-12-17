import * as fs from 'node:fs/promises';
import path from 'node:path';

export interface AntigravityWriteEvidenceRecord {
  version: 1;
  mode: 'create' | 'overwrite' | 'append' | 'too_large' | 'diff_budget_exceeded' | 'binary';
  path: string;
  contentSha256: string;
  added?: number;
  deleted?: number;
  files?: number;
  stepIdx?: number;
  toolCallId?: string;
  recordedAt: number;
}

export interface AntigravityWriteEvidenceMatch {
  filePath: string;
  evidence: AntigravityWriteEvidenceRecord;
}

const FALLBACK_WINDOW_MS = 120_000;
const REAP_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function safeId(value: string): string {
  const base = path.basename(String(value));
  const safe = base.replace(/[^a-zA-Z0-9_-]/g, '_');
  return safe || 'unknown';
}

function normalizePathKey(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isValidEvidence(value: unknown): value is AntigravityWriteEvidenceRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (obj.version !== 1) return false;
  if (typeof obj.path !== 'string' || !obj.path) return false;
  if (typeof obj.contentSha256 !== 'string' || !obj.contentSha256) return false;
  if (typeof obj.recordedAt !== 'number' || !Number.isFinite(obj.recordedAt)) return false;
  return [
    'create',
    'overwrite',
    'append',
    'too_large',
    'diff_budget_exceeded',
    'binary',
  ].includes(String(obj.mode));
}

export class AntigravityWriteEvidenceStore {
  private readonly rootDir: string;
  private lastReapAtMs = 0;

  constructor(dataDir: string, product: 'antigravity' | 'antigravity-cli') {
    this.rootDir = path.join(dataDir, 'state', product, 'write-evidence');
  }

  async loadSession(sessionId: string): Promise<AntigravityWriteEvidenceMatch[]> {
    const dir = path.join(this.rootDir, safeId(sessionId));
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      return [];
    }
    const items: AntigravityWriteEvidenceMatch[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const filePath = path.join(dir, name);
      try {
        const raw = await fs.readFile(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (isValidEvidence(parsed)) {
          items.push({ filePath, evidence: parsed });
        }
      } catch {
        // Ignore partial or corrupt single evidence files.
      }
    }
    items.sort((a, b) => a.evidence.recordedAt - b.evidence.recordedAt);
    return items;
  }

  matchFromLoaded(
    loaded: AntigravityWriteEvidenceMatch[],
    used: Set<string>,
    query: { stepIdx: number; path: string; contentSha256: string; createdAtMs: number },
  ): AntigravityWriteEvidenceMatch | undefined {
    const targetKey = normalizePathKey(query.path);
    // 1. Exact stepIdx + path + contentSha256 match
    for (const item of loaded) {
      if (used.has(item.filePath)) continue;
      if (
        item.evidence.stepIdx === query.stepIdx
        && item.evidence.contentSha256 === query.contentSha256
        && normalizePathKey(item.evidence.path) === targetKey
      ) {
        used.add(item.filePath);
        return item;
      }
    }
    // 2. Fallback: path + contentSha256 within close time window (handles stepIdx offset)
    let best: AntigravityWriteEvidenceMatch | undefined;
    let bestDelta = Infinity;
    for (const item of loaded) {
      if (used.has(item.filePath)) continue;
      if (
        item.evidence.contentSha256 !== query.contentSha256
        || normalizePathKey(item.evidence.path) !== targetKey
      ) {
        continue;
      }
      const delta = Math.abs(item.evidence.recordedAt - query.createdAtMs);
      if (delta <= FALLBACK_WINDOW_MS && delta < bestDelta) {
        best = item;
        bestDelta = delta;
      }
    }
    if (best) used.add(best.filePath);
    return best;
  }

  async consumeFiles(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) return;
    const dirs = new Set<string>();
    for (const filePath of filePaths) {
      dirs.add(path.dirname(filePath));
      try {
        await fs.unlink(filePath);
      } catch {
        // Already removed.
      }
    }
    for (const dir of dirs) {
      try {
        const remaining = await fs.readdir(dir);
        if (remaining.length === 0) await fs.rmdir(dir);
      } catch {
        // Ignore.
      }
    }
  }

  async maybeReap(nowMs = Date.now()): Promise<void> {
    if (nowMs - this.lastReapAtMs < 60 * 60 * 1000) return;
    this.lastReapAtMs = nowMs;
    let names: string[];
    try {
      names = await fs.readdir(this.rootDir);
    } catch {
      return;
    }
    for (const name of names) {
      const dir = path.join(this.rootDir, name);
      try {
        const stat = await fs.stat(dir);
        if (!stat.isDirectory() || nowMs - stat.mtimeMs <= REAP_AGE_MS) continue;
        await fs.rm(dir, { recursive: true, force: true });
      } catch {
        // Ignore single corrupt directory.
      }
    }
  }
}
