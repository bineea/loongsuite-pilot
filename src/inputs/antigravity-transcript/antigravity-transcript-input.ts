import * as fs from 'node:fs/promises';
import { watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaseInput, type InputOptions } from '../base/base-input.js';
import { ClientType, CollectionMethod, type AgentActivityEntry } from '../../types/index.js';
import { directoryExists, resolveHome } from '../../utils/fs-utils.js';
import { loadDatabaseSync } from '../../utils/node-sqlite.js';
import { parseAntigravityChunk, type AntigravityRawLine } from './antigravity-transcript-parser.js';
import { AntigravityWriteEvidenceStore } from './antigravity-write-evidence-store.js';

const MAX_SCAN_BYTES_PER_FILE = 16 * 1024 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const HISTORY_WINDOW_DAYS = 200;
const WORKSPACE_CACHE_TTL_MS = 60_000;

interface AntigravityFileCursor {
  identity: string;
  offset: number;
  size: number;
  anchor: string;
}

interface AntigravityCheckpointState {
  schema: 1;
  files: Record<string, AntigravityFileCursor>;
}

export interface AntigravityTranscriptInputOptions extends InputOptions {
  product: 'antigravity' | 'antigravity-cli';
  dataDir: string;
  rootDir?: string;
}

export function defaultAntigravityRootDir(product: 'antigravity' | 'antigravity-cli'): string {
  return resolveHome(product === 'antigravity-cli' ? '~/.gemini/antigravity-cli' : '~/.gemini/antigravity');
}

function parseWorkspaceUri(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
    const first = parsed[0];
    if (typeof first !== 'string' || !first) return undefined;
    if (first.startsWith('file://')) {
      return fileURLToPath(first);
    }
    return path.isAbsolute(first) ? first : undefined;
  } catch {
    return undefined;
  }
}

export class AntigravityTranscriptInput extends BaseInput {
  readonly id: string;
  readonly agentType: ClientType;
  readonly collectionMethod = CollectionMethod.SessionFilePolling;

  private readonly product: 'antigravity' | 'antigravity-cli';
  private readonly rootDir: string;
  private readonly brainDir: string;
  private readonly summariesDbPath: string;
  private readonly evidenceStore: AntigravityWriteEvidenceStore;
  private watcher: FSWatcher | null = null;
  private wakeupTimer: ReturnType<typeof setTimeout> | null = null;
  private workspaceCache = new Map<string, string>();
  private workspaceCacheLoadedAt = 0;

  constructor(opts: AntigravityTranscriptInputOptions) {
    super(opts);
    this.product = opts.product;
    this.id = opts.product === 'antigravity-cli' ? 'antigravity-cli-transcript' : 'antigravity-transcript';
    this.agentType = opts.product === 'antigravity-cli' ? ClientType.AntigravityCli : ClientType.Antigravity;
    this.rootDir = opts.rootDir ? path.resolve(resolveHome(opts.rootDir)) : defaultAntigravityRootDir(opts.product);
    this.brainDir = path.join(this.rootDir, 'brain');
    this.summariesDbPath = path.join(this.rootDir, 'conversation_summaries.db');
    this.evidenceStore = new AntigravityWriteEvidenceStore(opts.dataDir, opts.product);
  }

  static getWatchPaths(product: 'antigravity' | 'antigravity-cli', rootDir?: string): string[] {
    const base = rootDir ? path.resolve(resolveHome(rootDir)) : defaultAntigravityRootDir(product);
    return [path.join(base, 'brain')];
  }

  static async checkAvailability(product: 'antigravity' | 'antigravity-cli', rootDir?: string): Promise<boolean> {
    const base = rootDir ? path.resolve(resolveHome(rootDir)) : defaultAntigravityRootDir(product);
    return directoryExists(path.join(base, 'brain'));
  }

  protected override async onStart(): Promise<void> {
    try {
      this.watcher = watch(this.brainDir, { persistent: false, recursive: true }, (_event, name) => {
        if (name && !String(name).endsWith('transcript_full.jsonl')) return;
        if (this.wakeupTimer) return;
        this.wakeupTimer = setTimeout(() => {
          this.wakeupTimer = null;
          this.requestCollection();
        }, 1000);
        this.wakeupTimer.unref();
      });
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = null;
      });
    } catch {
      // Recursive fs.watch may be unsupported on some platforms; polling remains active.
    }
  }

  protected override async onStop(): Promise<void> {
    this.watcher?.close();
    this.watcher = null;
    if (this.wakeupTimer) {
      clearTimeout(this.wakeupTimer);
      this.wakeupTimer = null;
    }
  }

  protected async collect(): Promise<AgentActivityEntry[]> {
    const discovered = await this.discoverTranscripts();
    if (!discovered.complete) {
      // Directory temporarily unavailable: preserve all existing checkpoints.
      return [];
    }

    await this.evidenceStore.maybeReap();
    this.refreshWorkspaceCacheIfStale();

    const state = this.loadCheckpoint();
    const nextFiles: Record<string, AntigravityFileCursor> = { ...state.files };
    const seenKeys = new Set<string>();
    const entries: AgentActivityEntry[] = [];
    const consumedEvidence: string[] = [];

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayStartMs = today.getTime();
    const cutoffDate = new Date(todayStartMs);
    cutoffDate.setDate(cutoffDate.getDate() - HISTORY_WINDOW_DAYS);
    const cutoffMs = cutoffDate.getTime();

    for (const item of discovered.files) {
      seenKeys.add(item.sessionId);
      let stat;
      try {
        stat = await fs.stat(item.transcriptPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;

      const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
      const previous = nextFiles[item.sessionId];
      let startOffset = 0;
      if (previous && previous.identity === identity && previous.offset <= stat.size) {
        if (previous.offset === 0 || (await this.readAnchor(item.transcriptPath, previous.offset)) === previous.anchor) {
          startOffset = previous.offset;
        }
      }
      if (startOffset >= stat.size) {
        if (!previous || previous.identity !== identity || previous.size !== stat.size) {
          nextFiles[item.sessionId] = {
            identity,
            offset: startOffset,
            size: stat.size,
            anchor: await this.readAnchor(item.transcriptPath, startOffset),
          };
        }
        continue;
      }

      const chunk = await this.readCompleteJsonLines(item.transcriptPath, startOffset, stat.size);
      if (chunk.lines.length === 0) {
        if (chunk.nextOffset > startOffset) {
          nextFiles[item.sessionId] = {
            identity,
            offset: chunk.nextOffset,
            size: stat.size,
            anchor: await this.readAnchor(item.transcriptPath, chunk.nextOffset),
          };
        }
        continue;
      }

      const loadedEvidence = await this.evidenceStore.loadSession(item.sessionId);
      const usedEvidence = new Set<string>();
      const parsed = parseAntigravityChunk(chunk.lines, {
        agentType: this.product,
        sessionId: item.sessionId,
        workspacePath: this.workspaceCache.get(item.sessionId),
        todayStartMs,
        cutoffMs,
        matchWriteEvidence: (query) =>
          this.evidenceStore.matchFromLoaded(loadedEvidence, usedEvidence, query),
      });

      entries.push(...parsed.entries);
      consumedEvidence.push(...parsed.consumedEvidenceFiles);

      const committedOffset = Math.max(startOffset, parsed.nextOffset);
      nextFiles[item.sessionId] = {
        identity,
        offset: committedOffset,
        size: stat.size,
        anchor: await this.readAnchor(item.transcriptPath, committedOffset),
      };
    }

    // Prune checkpoints only when complete scan confirmed transcript no longer exists.
    for (const sessionId of Object.keys(nextFiles)) {
      if (seenKeys.has(sessionId)) continue;
      const missingPath = path.join(this.brainDir, sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
      try {
        await fs.stat(missingPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          delete nextFiles[sessionId];
        }
      }
    }

    this.saveCheckpoint({ schema: 1, files: nextFiles });
    await this.evidenceStore.consumeFiles(consumedEvidence);
    return entries;
  }

  private loadCheckpoint(): AntigravityCheckpointState {
    const raw = this.getState().extra?.antigravityTranscript as AntigravityCheckpointState | undefined;
    if (raw && raw.schema === 1 && raw.files && typeof raw.files === 'object') {
      return raw;
    }
    return { schema: 1, files: {} };
  }

  private saveCheckpoint(state: AntigravityCheckpointState): void {
    const current = this.getState();
    this.setState({
      extra: {
        ...(current.extra ?? {}),
        antigravityTranscript: state,
      },
    });
  }

  private async discoverTranscripts(): Promise<{
    complete: boolean;
    files: Array<{ sessionId: string; transcriptPath: string }>;
  }> {
    let entries;
    try {
      entries = await fs.readdir(this.brainDir, { withFileTypes: true });
    } catch {
      return { complete: false, files: [] };
    }
    const files: Array<{ sessionId: string; transcriptPath: string }> = [];
    for (const dirent of entries) {
      if (!dirent.isDirectory()) continue;
      const transcriptPath = path.join(
        this.brainDir,
        dirent.name,
        '.system_generated',
        'logs',
        'transcript_full.jsonl',
      );
      try {
        const stat = await fs.stat(transcriptPath);
        if (stat.isFile()) {
          files.push({ sessionId: dirent.name, transcriptPath });
        }
      } catch {
        // Directory without transcript_full.jsonl yet.
      }
    }
    files.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    return { complete: true, files };
  }

  private async readAnchor(filePath: string, offset: number): Promise<string> {
    if (offset <= 0) return '';
    const handle = await fs.open(filePath, 'r');
    try {
      const len = Math.min(64, offset);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await handle.read(buf, 0, len, offset - len);
      return buf.subarray(0, bytesRead).toString('base64');
    } finally {
      await handle.close();
    }
  }

  private async readCompleteJsonLines(
    filePath: string,
    startOffset: number,
    fileSize: number,
  ): Promise<{ lines: AntigravityRawLine[]; nextOffset: number }> {
    const bytesToRead = Math.min(fileSize - startOffset, MAX_SCAN_BYTES_PER_FILE);
    if (bytesToRead <= 0) return { lines: [], nextOffset: startOffset };

    const handle = await fs.open(filePath, 'r');
    let buffer: Buffer;
    let bytesRead: number;
    try {
      buffer = Buffer.alloc(bytesToRead);
      const res = await handle.read(buffer, 0, bytesToRead, startOffset);
      bytesRead = res.bytesRead;
    } finally {
      await handle.close();
    }

    const slice = buffer.subarray(0, bytesRead);
    const lines: AntigravityRawLine[] = [];
    let pos = 0;
    let nextOffset = startOffset;

    while (pos < slice.length) {
      const nl = slice.indexOf(0x0a, pos);
      if (nl === -1) break; // Incomplete trailing line; do not advance past it.
      const lineStart = startOffset + pos;
      const lineEnd = startOffset + nl + 1;
      const lineBuf = slice.subarray(pos, nl);
      pos = nl + 1;
      nextOffset = lineEnd;

      if (lineBuf.length === 0 || lineBuf.length > MAX_LINE_BYTES) continue;
      const trimmed = lineBuf.toString('utf8').trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          lines.push({
            startOffset: lineStart,
            endOffset: lineEnd,
            record: parsed as Record<string, unknown>,
          });
        }
      } catch {
        // Skip corrupt complete line without stalling subsequent valid steps.
      }
    }

    return { lines, nextOffset };
  }

  private refreshWorkspaceCacheIfStale(): void {
    const now = Date.now();
    if (now - this.workspaceCacheLoadedAt < WORKSPACE_CACHE_TTL_MS) return;
    this.workspaceCacheLoadedAt = now;
    const DatabaseSync = loadDatabaseSync();
    if (!DatabaseSync) return;
    try {
      const db = new DatabaseSync(this.summariesDbPath, { readOnly: true });
      try {
        const rows = db
          .prepare('SELECT conversation_id, workspace_uris FROM conversation_summaries')
          .all() as Array<{ conversation_id: string; workspace_uris: string }>;
        const next = new Map<string, string>();
        for (const row of rows) {
          const ws = parseWorkspaceUri(row.workspace_uris);
          if (ws) next.set(row.conversation_id, ws);
        }
        this.workspaceCache = next;
      } finally {
        db.close();
      }
    } catch {
      // Optional metadata; repo attribution resolves directly from edited file paths.
    }
  }
}
