#!/usr/bin/env node
// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

/**
 * antigravity-hook-processor.mjs — Antigravity PreToolUse hook processor.
 *
 * Usage:
 *   node antigravity-hook-processor.mjs <product: antigravity|antigravity-cli|auto> <subcommand: pre-tool-use>
 *
 * Important Antigravity PreToolUse contract:
 *   Never emit `{"decision": "allow"}` or `{"decision": "deny"}` on stdout so
 *   this telemetry observer never overrides user permission policies. Always
 *   exit 0 with empty stdout (fail-open).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodePayload } from './shared/decode-payload.mjs';
import {
  appendWriteEvidence,
  computeWriteEvidence,
  detectAntigravityProduct,
  reapWriteEvidence,
} from './antigravity/write-evidence.mjs';

function resolveDataDir() {
  return process.env.LOONGSUITE_PILOT_DATA_DIR || path.join(os.homedir(), '.loongsuite-pilot');
}

export function processAntigravityHookPayload(payload, { expectedProduct = 'auto', dataDir = resolveDataDir() } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { recorded: false, reason: 'invalid_payload' };
  }
  const detected = detectAntigravityProduct(payload);
  if (expectedProduct === 'antigravity' || expectedProduct === 'antigravity-cli') {
    if (detected && detected !== expectedProduct) {
      return { recorded: false, reason: 'product_mismatch' };
    }
  }
  const product = (expectedProduct === 'antigravity' || expectedProduct === 'antigravity-cli')
    ? expectedProduct
    : detected;
  if (!product) return { recorded: false, reason: 'unknown_product' };

  const sessionId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
  if (!sessionId) return { recorded: false, reason: 'missing_session' };

  const evidence = computeWriteEvidence(payload);
  if (!evidence) return { recorded: false, reason: 'no_evidence' };

  const recorded = appendWriteEvidence(dataDir, product, sessionId, evidence);
  reapWriteEvidence(dataDir, product);
  return { recorded, product, mode: evidence.mode };
}

function main() {
  const args = process.argv.slice(2);
  let expectedProduct = 'auto';
  let subcommand = 'pre-tool-use';
  if (args.length >= 2) {
    expectedProduct = args[0];
    subcommand = args[1];
  } else if (args.length === 1) {
    subcommand = args[0];
  }

  if (subcommand !== 'pre-tool-use') {
    process.exit(0);
  }

  let raw = '';
  try {
    raw = decodePayload(fs.readFileSync(0));
  } catch {
    process.exit(0);
  }
  if (!raw.trim()) {
    process.exit(0);
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }

  try {
    processAntigravityHookPayload(payload, { expectedProduct });
  } catch {
    // Fail-open: never block Antigravity tool execution.
  }
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  main();
}
