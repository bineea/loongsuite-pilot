import { mkdtemp, mkdir, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { StateStore } from '../../../../src/checkpoints/state-store.js';
import { AntigravityTranscriptInput } from '../../../../src/inputs/antigravity-transcript/antigravity-transcript-input.js';
import { CodeChangeProcessor } from '../../../../src/normalization/code-change-processor.js';
import { processAntigravityHookPayload } from '../../../../assets/hooks/antigravity-hook-processor.mjs';

vi.mock('../../../../src/utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

function isoForToday(hour = 10, minute = 0, second = 0): string {
  const d = new Date();
  d.setHours(hour, minute, second, 0);
  return d.toISOString();
}

function isoDaysAgo(days: number): string {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - days);
  return d.toISOString();
}

describe('AntigravityTranscriptInput', () => {
  it('解析 edit_file 单/多编辑、非覆盖 write_file、PreToolUse 覆盖写入及失败操作，并消费写前证据', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'pilot-ag-input-'));
    try {
      const dataDir = path.join(tmp, 'pilot');
      const rootDir = path.join(tmp, 'antigravity');
      const sessionId = 'conv-1001';
      const logsDir = path.join(rootDir, 'brain', sessionId, '.system_generated', 'logs');
      await mkdir(logsDir, { recursive: true });
      const transcriptPath = path.join(logsDir, 'transcript_full.jsonl');

      const existingFile = path.join(tmp, 'existing.ts');
      await writeFile(existingFile, 'a\nb\nc\n', 'utf8');
      const overwriteContent = 'a\nb-mod\nc\nd\n';
      processAntigravityHookPayload({
        conversationId: sessionId,
        transcriptPath,
        stepIdx: 4,
        toolCall: {
          id: 'call-ov',
          name: 'write_file',
          args: { Path: existingFile, Content: overwriteContent, Overwrite: true },
        },
      }, { expectedProduct: 'antigravity', dataDir });

      const t1 = isoForToday(9, 0, 0);
      const t2 = isoForToday(9, 0, 2);
      const records = [
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: t1,
          model: 'gemini-4-neon-high',
          input_tokens: 1000,
          cache_read_tokens: 200,
          output_tokens: 150,
          tool_calls: [
            { name: 'edit_file', args: { Path: path.join(tmp, 'a.ts'), Target: 'x', Replacement: 'y' } },
            { name: 'edit_file', args: { Path: path.join(tmp, 'b.ts'), Edits: [{ Target: '1', Replacement: '2' }] } },
            { name: 'write_file', args: { Path: path.join(tmp, 'existing.ts'), Content: overwriteContent, Overwrite: true } },
            { name: 'write_file', args: { Path: path.join(tmp, 'new.ts'), Content: 'l1\nl2\nl3\n' } },
            { name: 'write_file', args: { Path: path.join(tmp, 'no-hook.ts'), Content: 'hello\n', Overwrite: true } },
            { name: 'edit_file', args: { Path: path.join(tmp, 'fail.ts'), Target: 'missing', Replacement: 'z' } },
            { name: 'update_focus', args: { focus: 'Testing' } },
          ],
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: t1,
          content: `Created At: ${t1}\nCompleted At: ${t2}\nMade 1 replacement in ${path.join(tmp, 'a.ts')} starting at line 10 (+3/-1 lines).`,
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: t1,
          content: `Created At: ${t1}\nCompleted At: ${t2}\nApplied 2 edits (2 replacements) in ${path.join(tmp, 'b.ts')} (+5/-2 lines).`,
        },
        {
          step_index: 4,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: t1,
          content: `Created At: ${t1}\nCompleted At: ${t2}\nCreated file.`,
        },
        {
          step_index: 5,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: t1,
          content: `Created At: ${t1}\nCompleted At: ${t2}\nCreated file.`,
        },
        {
          step_index: 6,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: t1,
          content: `Created At: ${t1}\nCompleted At: ${t2}\nCreated file.`,
        },
        {
          step_index: 7,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'ERROR',
          created_at: t1,
          error: 'target content not found',
          content: `Created At: ${t1}\nCompleted At: ${t2}\nEncountered error in step execution: target content not found`,
        },
        {
          step_index: 8,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: t1,
          content: `Created At: ${t1}\nCompleted At: ${t2}\nOK`,
        },
      ];
      await writeFile(transcriptPath, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

      const stateStore = new StateStore(path.join(dataDir, 'logs', 'input-state.json'));
      const input = new AntigravityTranscriptInput({ product: 'antigravity', dataDir, rootDir, stateStore });
      const entries = await (input as any).collect();
      const processor = new CodeChangeProcessor();
      processor.enrich(entries);

      const toolResults = entries.filter((e: any) => e['event.name'] === 'tool.result');
      expect(toolResults).toHaveLength(7);

      expect(toolResults[0]).toMatchObject({
        'gen_ai.agent.type': 'antigravity',
        'gen_ai.tool.name': 'edit_file',
        'gen_ai.tool.call.duration': 2000,
        'gen_ai.code.change_status': 'measured',
        'gen_ai.code.lines_added': 3,
        'gen_ai.code.lines_deleted': 1,
        'gen_ai.code.files_changed': 1,
      });
      expect(toolResults[1]).toMatchObject({
        'gen_ai.tool.name': 'edit_file',
        'gen_ai.code.change_status': 'measured',
        'gen_ai.code.lines_added': 5,
        'gen_ai.code.lines_deleted': 2,
        'gen_ai.code.files_changed': 1,
      });
      // Overwrite=true matched PreToolUse write-evidence
      expect(toolResults[2]).toMatchObject({
        'gen_ai.tool.name': 'write_file',
        'gen_ai.code.change_status': 'measured',
        'gen_ai.code.lines_added': 2,
        'gen_ai.code.lines_deleted': 1,
        'gen_ai.code.files_changed': 1,
      });
      // Non-overwrite write_file measured directly from transcript
      expect(toolResults[3]).toMatchObject({
        'gen_ai.tool.name': 'write_file',
        'gen_ai.code.change_status': 'measured',
        'gen_ai.code.lines_added': 3,
        'gen_ai.code.lines_deleted': 0,
        'gen_ai.code.files_changed': 1,
      });
      // Overwrite=true without PreToolUse evidence stays unmeasured
      expect(toolResults[4]).toMatchObject({
        'gen_ai.tool.name': 'write_file',
        'gen_ai.code.change_status': 'unmeasured',
        'gen_ai.code.change_reason': 'missing_original_content',
      });
      // Failed edit
      expect(toolResults[5]).toMatchObject({
        'gen_ai.tool.name': 'edit_file',
        'gen_ai.code.change_status': 'failed',
      });
      // Non-edit built-in tool
      expect(toolResults[6]).toMatchObject({
        'gen_ai.tool.name': 'update_focus',
        'gen_ai.code.change_status': 'not_applicable',
      });

      // Raw file content is stripped before output
      expect(JSON.stringify(toolResults[3]['gen_ai.tool.call.result'])).not.toContain('l1');

      // Second collect is idempotent (0 new entries)
      const second = await (input as any).collect();
      expect(second).toHaveLength(0);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('未完成的工具批次保留游标，补齐后产出；历史非今日记录仅回补代码编辑不混入今日 Token；支持 CLI 产品标识', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'pilot-ag-cli-'));
    try {
      const dataDir = path.join(tmp, 'pilot');
      const rootDir = path.join(tmp, 'antigravity-cli');
      const sessionId = 'cli-conv-1';
      const logsDir = path.join(rootDir, 'brain', sessionId, '.system_generated', 'logs');
      await mkdir(logsDir, { recursive: true });
      const transcriptPath = path.join(logsDir, 'transcript_full.jsonl');

      const yesterday = isoDaysAgo(1);
      const today = isoForToday(11, 0, 0);

      // Write 1 historical edit from yesterday + 1 incomplete today PLANNER_RESPONSE (missing GENERIC)
      const initialLines = [
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: yesterday,
          model: 'gemini-4-neon-high',
          input_tokens: 5000,
          output_tokens: 500,
          tool_calls: [
            { name: 'edit_file', args: { Path: path.join(tmp, 'old.ts'), Target: 'a', Replacement: 'b' } },
            { name: 'run_command', args: { CommandLine: 'npm test' } },
          ],
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: yesterday,
          content: `Created At: ${yesterday}\nCompleted At: ${yesterday}\nMade 1 replacement in ${path.join(tmp, 'old.ts')} starting at line 1 (+4/-2 lines).`,
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: yesterday,
          content: `Created At: ${yesterday}\nCompleted At: ${yesterday}\nOK`,
        },
        {
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: today,
          model: 'gemini-4-neon-high',
          input_tokens: 800,
          output_tokens: 100,
          tool_calls: [
            { name: 'edit_file', args: { Path: path.join(tmp, 'live.ts'), Target: 'x', Replacement: 'y' } },
          ],
        },
      ];
      await writeFile(transcriptPath, initialLines.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

      const stateStore = new StateStore(path.join(dataDir, 'logs', 'input-state.json'));
      const input = new AntigravityTranscriptInput({ product: 'antigravity-cli', dataDir, rootDir, stateStore });

      const first = await (input as any).collect();
      // Only yesterday's edit_file tool.result should be emitted (no yesterday llm.response or run_command, and today's incomplete batch held)
      expect(first).toHaveLength(1);
      expect(first[0]['event.name']).toBe('tool.result');
      expect(first[0]['gen_ai.agent.type']).toBe('antigravity-cli');
      expect(first[0]['gen_ai.tool.name']).toBe('edit_file');

      // Now append the GENERIC result for step 4
      await appendFile(
        transcriptPath,
        JSON.stringify({
          step_index: 5,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: today,
          content: `Created At: ${today}\nCompleted At: ${today}\nMade 1 replacement in ${path.join(tmp, 'live.ts')} starting at line 2 (+2/-0 lines).`,
        }) + '\n',
        'utf8',
      );

      const second = await (input as any).collect();
      const processor = new CodeChangeProcessor();
      processor.enrich(second);
      expect(second.some((e: any) => e['event.name'] === 'llm.response')).toBe(true);
      const liveResult = second.find((e: any) => e['event.name'] === 'tool.result');
      expect(liveResult).toMatchObject({
        'gen_ai.agent.type': 'antigravity-cli',
        'gen_ai.code.change_status': 'measured',
        'gen_ai.code.lines_added': 2,
        'gen_ai.code.lines_deleted': 0,
        'gen_ai.code.files_changed': 1,
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
