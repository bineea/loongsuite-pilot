import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeWriteEvidence,
  detectAntigravityProduct,
  diffTextLines,
  writeEvidenceSessionDir,
} from '../../../../assets/hooks/antigravity/write-evidence.mjs';
import { processAntigravityHookPayload } from '../../../../assets/hooks/antigravity-hook-processor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROCESSOR_PATH = path.resolve(__dirname, '../../../../assets/hooks/antigravity-hook-processor.mjs');

describe('Antigravity PreToolUse write_file 写前证据', () => {
  it('准确识别客户端与 CLI 产品目录', () => {
    expect(detectAntigravityProduct({
      transcriptPath: 'C:\\Users\\demo\\.gemini\\antigravity\\brain\\s1\\.system_generated\\logs\\transcript.jsonl',
    })).toBe('antigravity');
    expect(detectAntigravityProduct({
      transcriptPath: '/home/demo/.gemini/antigravity-cli/brain/s1/.system_generated/logs/transcript.jsonl',
    })).toBe('antigravity-cli');
    expect(detectAntigravityProduct({
      artifactDirectoryPath: 'C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\s1',
    })).toBe('antigravity-cli');
  });

  it('新建文件、覆盖已有文件与追加写入均只落盘数值证据不保存源码', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-write-ev-'));
    try {
      const dataDir = path.join(tmp, 'pilot');
      const newFile = path.join(tmp, 'brand-new.ts');
      const createRes = processAntigravityHookPayload({
        conversationId: 'sess-1',
        transcriptPath: '/home/demo/.gemini/antigravity/brain/sess-1/.system_generated/logs/transcript.jsonl',
        stepIdx: 10,
        toolCall: {
          id: 'call-1',
          name: 'write_file',
          args: { Path: newFile, Content: 'alpha\nbeta\n', Overwrite: true },
        },
      }, { expectedProduct: 'antigravity', dataDir });
      expect(createRes).toEqual({ recorded: true, product: 'antigravity', mode: 'create' });

      const existingFile = path.join(tmp, 'existing.ts');
      fs.writeFileSync(existingFile, 'one\ntwo\nthree\n', 'utf8');
      const overwriteRes = processAntigravityHookPayload({
        conversationId: 'sess-1',
        transcriptPath: '/home/demo/.gemini/antigravity/brain/sess-1/.system_generated/logs/transcript.jsonl',
        stepIdx: 12,
        toolCall: {
          id: 'call-2',
          name: 'write_file',
          args: { Path: existingFile, Content: 'one\ntwo-changed\nthree\nfour\n', Overwrite: true },
        },
      }, { expectedProduct: 'antigravity', dataDir });
      expect(overwriteRes).toEqual({ recorded: true, product: 'antigravity', mode: 'overwrite' });

      const appendRes = processAntigravityHookPayload({
        conversationId: 'sess-1',
        transcriptPath: '/home/demo/.gemini/antigravity/brain/sess-1/.system_generated/logs/transcript.jsonl',
        stepIdx: 14,
        toolCall: {
          id: 'call-3',
          name: 'write_file',
          args: { Path: existingFile, Content: 'five\nsix\n', Append: true },
        },
      }, { expectedProduct: 'antigravity', dataDir });
      expect(appendRes).toEqual({ recorded: true, product: 'antigravity', mode: 'append' });

      const dir = writeEvidenceSessionDir(dataDir, 'antigravity', 'sess-1');
      const files = fs.readdirSync(dir).map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
      expect(files).toHaveLength(3);
      for (const file of files) {
        const raw = JSON.stringify(file);
        expect(raw).not.toContain('two-changed');
        expect(raw).not.toContain('alpha');
      }
      const byStep = new Map(files.map((f) => [f.stepIdx, f]));
      expect(byStep.get(10)).toMatchObject({ mode: 'create', added: 2, deleted: 0, files: 1 });
      expect(byStep.get(12)).toMatchObject({ mode: 'overwrite', added: 2, deleted: 1, files: 1 });
      expect(byStep.get(14)).toMatchObject({ mode: 'append', added: 2, deleted: 0, files: 1 });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('产品不匹配时忽略，不越权写证据；二进制和超大文件标为不可测量模式', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-write-ev-edge-'));
    try {
      const dataDir = path.join(tmp, 'pilot');
      const mismatch = processAntigravityHookPayload({
        conversationId: 'sess-cli',
        transcriptPath: '/home/demo/.gemini/antigravity-cli/brain/sess-cli/.system_generated/logs/transcript.jsonl',
        stepIdx: 5,
        toolCall: { name: 'write_file', args: { Path: path.join(tmp, 'a.txt'), Content: 'hi', Overwrite: true } },
      }, { expectedProduct: 'antigravity', dataDir });
      expect(mismatch).toEqual({ recorded: false, reason: 'product_mismatch' });

      const binPath = path.join(tmp, 'bin.dat');
      fs.writeFileSync(binPath, Buffer.from([0x00, 0x01, 0x02]));
      const binEv = computeWriteEvidence({
        stepIdx: 7,
        toolCall: { name: 'write_file', args: { Path: binPath, Content: 'text', Overwrite: true } },
      });
      expect(binEv?.mode).toBe('binary');

      const tooBig = computeWriteEvidence({
        stepIdx: 8,
        toolCall: { name: 'write_file', args: { Path: path.join(tmp, 'big.txt'), Content: 'a'.repeat(2 * 1024 * 1024 + 1), Overwrite: true } },
      });
      expect(tooBig?.mode).toBe('too_large');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('processor CLI 执行后 stdout 为空且退出码 0（不覆盖用户权限策略）', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-write-ev-cli-'));
    try {
      const dataDir = path.join(tmp, 'pilot');
      const target = path.join(tmp, 'demo.ts');
      const payload = JSON.stringify({
        conversationId: 'sess-cli-1',
        transcriptPath: '/home/demo/.gemini/antigravity-cli/brain/sess-cli-1/.system_generated/logs/transcript.jsonl',
        stepIdx: 3,
        toolCall: { id: 'tc-1', name: 'write_file', args: { Path: target, Content: 'x\ny\n', Overwrite: true } },
      });
      const stdout = execFileSync(process.execPath, [PROCESSOR_PATH, 'antigravity-cli', 'pre-tool-use'], {
        input: payload,
        env: { ...process.env, LOONGSUITE_PILOT_DATA_DIR: dataDir },
        encoding: 'utf8',
      });
      expect(stdout).toBe('');
      const dir = writeEvidenceSessionDir(dataDir, 'antigravity-cli', 'sess-cli-1');
      expect(fs.readdirSync(dir)).toHaveLength(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('diffTextLines 超过预算时返回 diff_budget_exceeded', () => {
    const before = Array.from({ length: 1100 }, (_, i) => `old-${i}`).join('\n');
    const after = Array.from({ length: 1100 }, (_, i) => `new-${i}`).join('\n');
    expect(diffTextLines(before, after)).toEqual({ reason: 'diff_budget_exceeded' });
  });
});
