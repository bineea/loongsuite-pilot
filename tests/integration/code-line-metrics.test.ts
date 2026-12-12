import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { InputManager } from '../../src/core/input-manager.js';
import { MetricsSummaryWriter } from '../../src/status-bar/metrics-summary-writer.js';
import { buildAgentActivityEntry, projectLogEntry } from '../../src/normalization/entry-builder.js';
import { getTodayDateString } from '../../src/utils/fs-utils.js';
import { MockFlusher } from '../helpers/mock-flusher.js';

vi.mock('../../src/utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

describe('文件修改证据到本地看板摘要', () => {
  it('经过统一采集、脱敏和 JSONL 后，按 Agent 分组并在重启后保持幂等', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'pilot-code-line-integration-'));
    try {
      const manager = new InputManager();
      const sink = new MockFlusher();
      manager.setFlusher(sink);
      manager.setMaskConfig({ mode: 'all', types: [], replacementMode: 'placeholder' });
      const call = buildAgentActivityEntry({
        'event.id': 'call', 'event.name': 'tool.call', 'gen_ai.agent.type': 'codex',
        'gen_ai.session.id': 'codex-session', 'gen_ai.tool.call.id': 'patch-call',
        'gen_ai.tool.name': 'apply_patch',
        'gen_ai.tool.call.arguments': { command: '*** Begin Patch\n*** Update File: example.ts\n@@\n-old\n+new\n+extra\n*** End Patch' },
      });
      const result = buildAgentActivityEntry({
        'event.id': 'result', 'event.name': 'tool.result', 'gen_ai.agent.type': 'codex',
        'gen_ai.session.id': 'codex-session', 'gen_ai.tool.call.id': 'patch-call',
        'gen_ai.tool.name': 'apply_patch',
        'gen_ai.tool.call.result': 'Success. Updated the following files:\nM example.ts',
        'tool.result.status': 'success',
      });
      const claude = buildAgentActivityEntry({
        'event.id': 'claude-result', 'event.name': 'tool.result', 'gen_ai.agent.type': 'claude-code',
        'gen_ai.session.id': 'claude-session', 'gen_ai.tool.call.id': 'write-call',
        'gen_ai.tool.name': 'Write', 'tool.result.status': 'success',
        'gen_ai.tool.call.result': { type: 'create', content: 'one\r\ntwo\r\n', filePath: 'new.ts', structuredPatch: [] },
      });
      await manager.flushPreparedEntries([call]);
      await manager.flushPreparedEntries([result, claude]);
      const records = sink.batchCalls.flat().map(entry => projectLogEntry(entry));
      const output = path.join(dataDir, 'logs', 'output');
      await mkdir(output, { recursive: true });
      const today = getTodayDateString();
      await writeFile(path.join(output, `mixed-${today}.jsonl`),
        [...records, ...records].map(record => JSON.stringify(record)).join('\n') + '\n');
      const config = { enabled: true, metricsSummaryIntervalMs: 60000, runtimeRefreshIntervalMs: 30000 };
      await new MetricsSummaryWriter(dataDir, config).refresh();
      await new MetricsSummaryWriter(dataDir, config).refresh();
      const summary = JSON.parse(await readFile(path.join(dataDir, 'logs', 'metrics-summary.json'), 'utf8'));
      expect(summary.ranges.today.codeChanges).toEqual([
        { agentType: 'claude-code', addedLines: 2, deletedLines: 0, filesChanged: 1,
          measuredOperations: 1, unmeasuredOperations: 0, failedOperations: 0 },
        { agentType: 'codex', addedLines: 2, deletedLines: 1, filesChanged: 1,
          measuredOperations: 1, unmeasuredOperations: 0, failedOperations: 0 },
      ]);
      expect(summary.ranges.sevenDays.codeChanges).toEqual(summary.ranges.today.codeChanges);
      expect(summary.ranges.thirtyDays.codeChanges).toEqual(summary.ranges.today.codeChanges);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('Antigravity 客户端与 CLI 分别汇总并按原始编辑日期分桶，且 HookStrategy 保留同文件第三方命名 hook', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'pilot-ag-integration-'));
    try {
      const { HookManager } = await import('../../src/hooks/hook-manager.js');
      const { HookStrategy } = await import('../../src/deployment/hook-strategy.js');
      const hooksJsonPath = path.join(dataDir, 'gemini-hooks.json');
      await writeFile(hooksJsonPath, JSON.stringify({
        'orca-status': { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo orca' }] }] },
      }, null, 2));
      const strategy = new HookStrategy(new HookManager(path.join(dataDir, 'hooks'), path.join(dataDir, 'logs')));
      const agDef = {
        id: 'antigravity',
        displayName: 'Antigravity',
        deployMode: 'hook' as const,
        detection: { paths: [], commands: [] },
        hook: {
          settingsPath: hooksJsonPath,
          hookRootKey: 'loongsuite-pilot-antigravity',
          events: ['PreToolUse'],
          hookCommand: path.join(dataDir, 'hooks', 'antigravity-loongsuite-pilot-hook.sh') + ' antigravity',
          format: 'nested' as const,
          matcher: 'write_file',
          eventSubcommand: 'kebab-case' as const,
          timeout: 10,
        },
      };
      expect(await strategy.needsDeploy(agDef)).toBe(true);
      const deployResult = await strategy.deploy(agDef);
      expect(deployResult.success).toBe(true);
      expect(await strategy.needsDeploy(agDef)).toBe(false);
      const deployedJson = JSON.parse(await readFile(hooksJsonPath, 'utf8'));
      expect(deployedJson['orca-status']).toBeDefined();
      expect(deployedJson['loongsuite-pilot-antigravity']?.PreToolUse?.[0]?.matcher).toBe('write_file');
      expect(await strategy.undeploy(agDef)).toBe(true);
      const undeployedJson = JSON.parse(await readFile(hooksJsonPath, 'utf8'));
      expect(undeployedJson['orca-status']).toBeDefined();
      expect(undeployedJson['loongsuite-pilot-antigravity']).toBeUndefined();

      const manager = new InputManager();
      const sink = new MockFlusher();
      manager.setFlusher(sink);
      const now = new Date();
      const yesterday = new Date(now);
      yesterday.setDate(yesterday.getDate() - 1);
      const yesterdayStr = [
        yesterday.getFullYear(),
        String(yesterday.getMonth() + 1).padStart(2, '0'),
        String(yesterday.getDate()).padStart(2, '0'),
      ].join('-');
      const today = getTodayDateString();

      const appToday = buildAgentActivityEntry({
        timestamp: now.getTime(),
        'event.id': 'ag-app-today',
        'event.name': 'tool.result',
        'gen_ai.agent.type': 'antigravity',
        'gen_ai.session.id': 'ag-s1',
        'gen_ai.tool.call.id': 'step-2@100',
        'gen_ai.tool.name': 'edit_file',
        'tool.result.status': 'success',
        'gen_ai.tool.call.result': { source: 'antigravity.edit_file', path: '/tmp/a.ts', added: 6, deleted: 2 },
      });
      const cliYesterday = buildAgentActivityEntry({
        timestamp: yesterday.getTime(),
        'event.id': 'ag-cli-yesterday',
        'event.name': 'tool.result',
        'gen_ai.agent.type': 'antigravity-cli',
        'gen_ai.session.id': 'ag-cli-s1',
        'gen_ai.tool.call.id': 'step-2@200',
        'gen_ai.tool.name': 'edit_file',
        'tool.result.status': 'success',
        'gen_ai.tool.call.result': { source: 'antigravity.edit_file', path: '/tmp/b.ts', added: 10, deleted: 1 },
      });
      await manager.flushPreparedEntries([appToday, cliYesterday]);
      const records = sink.batchCalls.flat().map(entry => projectLogEntry(entry));
      const output = path.join(dataDir, 'logs', 'output');
      await mkdir(output, { recursive: true });
      await writeFile(path.join(output, `antigravity-${today}.jsonl`),
        records.map(record => JSON.stringify(record)).join('\n') + '\n');

      const config = { enabled: true, metricsSummaryIntervalMs: 60000, runtimeRefreshIntervalMs: 30000 };
      await new MetricsSummaryWriter(dataDir, config).refresh();
      const summary = JSON.parse(await readFile(path.join(dataDir, 'logs', 'metrics-summary.json'), 'utf8'));
      expect(summary.ranges.today.codeChanges).toEqual([
        {
          agentType: 'antigravity', addedLines: 6, deletedLines: 2, filesChanged: 1,
          measuredOperations: 1, unmeasuredOperations: 0, failedOperations: 0,
        },
      ]);
      const yesterdayBucket = summary.codeChangeHistory.days.find((d: any) => d.day === yesterdayStr);
      expect(yesterdayBucket?.codeChanges).toEqual([
        {
          agentType: 'antigravity-cli', addedLines: 10, deletedLines: 1, filesChanged: 1,
          measuredOperations: 1, unmeasuredOperations: 0, failedOperations: 0,
        },
      ]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
