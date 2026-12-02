import { describe, expect, test, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  extractEditEvidence,
  appendToolEvidence,
  loadToolEvidence,
  consumeToolEvidence,
  reapToolEvidence,
} from '../../../../assets/hooks/claude-code/tool-evidence.mjs';

let DATA_DIR;

beforeEach(() => {
  DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-evidence-'));
});

afterEach(() => {
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
});

describe('extractEditEvidence', () => {
  test('Edit 只保留 filePath 与 structuredPatch.lines', () => {
    const evidence = extractEditEvidence('Edit', {
      filePath: 'a.ts',
      oldString: 'old',
      newString: 'new',
      originalFile: 'private original',
      structuredPatch: [
        { oldStart: 1, newStart: 1, lines: ['-old', '+new'], unrelated: 'hidden' },
      ],
      userModified: false,
      replaceAll: false,
    });
    expect(evidence).toEqual({
      filePath: 'a.ts',
      structuredPatch: [{ lines: ['-old', '+new'] }],
    });
  });

  test('Write 创建保留 type/content，update 保留 structuredPatch', () => {
    expect(extractEditEvidence('Write', {
      type: 'create',
      filePath: 'new.ts',
      content: 'a\n\nb\n',
      structuredPatch: [],
      originalFile: null,
    })).toEqual({ filePath: 'new.ts', type: 'create', content: 'a\n\nb\n' });

    expect(extractEditEvidence('Write', {
      type: 'update',
      filePath: 'existing.ts',
      content: 'after',
      structuredPatch: [{ lines: ['-before', '+after'] }],
      originalFile: 'before',
    })).toEqual({
      filePath: 'existing.ts',
      structuredPatch: [{ lines: ['-before', '+after'] }],
    });
  });

  test('MultiEdit 与 Edit 使用同一差异格式', () => {
    expect(extractEditEvidence('MultiEdit', {
      filePath: 'a.ts',
      structuredPatch: [{ lines: ['+one'] }],
    })).toEqual({ filePath: 'a.ts', structuredPatch: [{ lines: ['+one'] }] });
  });

  test('缺少可测量差异时返回 undefined', () => {
    expect(extractEditEvidence('Edit', { filePath: 'a.ts' })).toBeUndefined();
    expect(extractEditEvidence('Write', { type: 'create', filePath: 'a.ts' })).toBeUndefined();
    expect(extractEditEvidence('Edit', 'Error: no such file')).toBeUndefined();
    expect(extractEditEvidence('Bash', { structuredPatch: [{ lines: ['+x'] }] })).toBeUndefined();
  });

  test('超过单条证据上限时返回 undefined', () => {
    const huge = 'x'.repeat(2 * 1024 * 1024 + 1);
    expect(extractEditEvidence('Write', {
      type: 'create',
      filePath: 'big.ts',
      content: huge,
      structuredPatch: [],
    })).toBeUndefined();
  });
});

describe('tool evidence buffer', () => {
  const sessionId = 'session-1';

  test('按 session 追加并按 tool_use_id 加载', () => {
    expect(appendToolEvidence(DATA_DIR, {
      sessionId,
      toolUseId: 'tool_a',
      evidence: { filePath: 'a.ts', structuredPatch: [{ lines: ['-old', '+new'] }] },
    })).toBe(true);
    appendToolEvidence(DATA_DIR, {
      sessionId,
      toolUseId: 'tool_b',
      evidence: { filePath: 'b.ts', type: 'create', content: 'x\n' },
    });

    const map = loadToolEvidence(DATA_DIR, sessionId);
    expect(map.get('tool_a')).toEqual({
      filePath: 'a.ts',
      structuredPatch: [{ lines: ['-old', '+new'] }],
    });
    expect(map.get('tool_b')).toEqual({ filePath: 'b.ts', type: 'create', content: 'x\n' });
  });

  test('重复 tool_use_id 只保留首次写入', () => {
    appendToolEvidence(DATA_DIR, {
      sessionId,
      toolUseId: 'tool_a',
      evidence: { filePath: 'a.ts', structuredPatch: [{ lines: ['+first'] }] },
    });
    appendToolEvidence(DATA_DIR, {
      sessionId,
      toolUseId: 'tool_a',
      evidence: { filePath: 'a.ts', structuredPatch: [{ lines: ['+second'] }] },
    });
    const map = loadToolEvidence(DATA_DIR, sessionId);
    expect(map.size).toBe(1);
    expect(map.get('tool_a').structuredPatch[0].lines).toEqual(['+first']);
  });

  test('consume 删除已消费条目，全部消费后删除缓冲目录', () => {
    appendToolEvidence(DATA_DIR, {
      sessionId,
      toolUseId: 'tool_a',
      evidence: { filePath: 'a.ts', structuredPatch: [{ lines: ['+a'] }] },
    });
    appendToolEvidence(DATA_DIR, {
      sessionId,
      toolUseId: 'tool_b',
      evidence: { filePath: 'b.ts', structuredPatch: [{ lines: ['+b'] }] },
    });

    consumeToolEvidence(DATA_DIR, sessionId, new Set(['tool_a']));
    const remaining = loadToolEvidence(DATA_DIR, sessionId);
    expect([...remaining.keys()]).toEqual(['tool_b']);

    consumeToolEvidence(DATA_DIR, sessionId, new Set(['tool_b']));
    expect(loadToolEvidence(DATA_DIR, sessionId).size).toBe(0);
    expect(fs.existsSync(path.join(
      DATA_DIR, 'state', 'claude-code', 'tool-evidence', sessionId,
    ))).toBe(false);
  });

  test('损坏的单条证据被忽略且不影响其他证据', () => {
    appendToolEvidence(DATA_DIR, {
      sessionId,
      toolUseId: 'tool_a',
      evidence: { filePath: 'a.ts', structuredPatch: [{ lines: ['+a'] }] },
    });
    const dir = path.join(DATA_DIR, 'state', 'claude-code', 'tool-evidence', sessionId);
    fs.writeFileSync(path.join(dir, 'tool_broken.json'), '{not-json}', 'utf-8');
    const map = loadToolEvidence(DATA_DIR, sessionId);
    expect(map.size).toBe(1);
    expect(map.has('tool_a')).toBe(true);
  });

  test('会话异常退出留下的过期证据目录会被回收', () => {
    appendToolEvidence(DATA_DIR, {
      sessionId,
      toolUseId: 'tool_a',
      evidence: { filePath: 'a.ts', structuredPatch: [{ lines: ['+a'] }] },
    });
    const stale = path.join(DATA_DIR, 'state', 'claude-code', 'tool-evidence', 'stale-session');
    fs.mkdirSync(stale, { recursive: true });
    fs.writeFileSync(path.join(stale, 'tool_x.json'), '{}', 'utf-8');
    const eightDaysAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(stale, eightDaysAgo, eightDaysAgo);

    reapToolEvidence(DATA_DIR);

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(path.join(
      DATA_DIR, 'state', 'claude-code', 'tool-evidence', sessionId,
    ))).toBe(true);
  });
});
