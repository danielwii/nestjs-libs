/**
 * AWS Bedrock live smoke test（spec S1）
 *
 * 文件名使用 `.spec.live.ts`，因此默认 `bun test` 与 CI 不会发现它。
 * 只有显式指定本文件时，才会使用本地 Bedrock 凭证执行。
 *
 * 运行方式（凭证已在 .env 中配置时）：
 * ```bash
 * bun test ./features/llm/clients/bedrock.spec.live.ts
 * ```
 *
 * 或使用其他 profile 的 SigV4 凭证：
 * ```bash
 * eval "$(aws configure export-credentials --profile <name> --format env)"
 * AI_BEDROCK_REGION=us-east-2 bun test ./features/llm/clients/bedrock.spec.live.ts
 * ```
 */

import 'reflect-metadata';

import { getRegisteredModels } from '../types/model.types';
import { statelessInstructions } from './index';
import { LLM } from './llm.class';

import { describe, expect, it } from 'bun:test';

import type { LLMModelSpec } from '../types/model.types';

describe('bedrock live smoke', () => {
  it('generateText on bedrock:claude-haiku-4.5 returns text and usage', async () => {
    const result = await LLM.generateText({
      id: 'bedrock-live-smoke',
      model: 'bedrock:claude-haiku-4.5',
      instructions: statelessInstructions({ id: 'bedrock-live-smoke', text: 'Reply concisely.' }),
      messages: [{ role: 'user', content: 'Reply with exactly: hello bedrock' }],
      maxRetries: 0,
      timeout: 30_000,
    });

    console.log('[live-smoke] text:', result.text);
    console.log('[live-smoke] usage:', JSON.stringify(result.usage));

    expect(result.text.length).toBeGreaterThan(0);
    const usage = result.usage as Record<string, unknown>;
    const inputTokens = (usage.inputTokens ?? usage.promptTokens ?? 0) as number;
    const outputTokens = (usage.outputTokens ?? usage.completionTokens ?? 0) as number;
    expect(inputTokens).toBeGreaterThan(0);
    expect(outputTokens).toBeGreaterThan(0);
  }, 45_000);

  it('every registered bedrock:* key is actually invocable on this account', async () => {
    // get-foundation-model-availability 可能误报（opus-4.7 曾 AUTHORIZED 但不可调用），
    // 只有真实调用能证明 key 可用；发现不可用的 key 应从 registry 移除。
    const keys = getRegisteredModels().filter((k) => k.startsWith('bedrock:')) as LLMModelSpec[];
    expect(keys.length).toBeGreaterThan(0);

    const failures: string[] = [];
    for (const key of keys) {
      try {
        const r = await LLM.generateText({
          id: 'live-invocability',
          model: key,
          instructions: statelessInstructions({ id: 'live-invocability', text: 'Reply concisely.' }),
          messages: [{ role: 'user', content: 'Reply with exactly: ok' }],
          maxRetries: 0,
          timeout: 60_000,
        });
        console.log(`[live-smoke] ${key}: OK ${JSON.stringify(r.text.slice(0, 20))}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.log(`[live-smoke] ${key}: FAIL ${msg.slice(0, 160)}`);
        failures.push(key);
      }
    }

    expect(failures).toEqual([]);
  }, 600_000);

  it('default tier: anthropic model works without serviceTier (不下发 tier 字段)', async () => {
    // Claude 全系不支持 flex/priority(live 实证 2026-07-20),default 调用是其在生产上的唯一形态。
    const r = await LLM.generateText({
      id: 'live-default-tier',
      model: 'bedrock:claude-haiku-4.5',
      instructions: statelessInstructions({ id: 'live-default-tier', text: 'Reply concisely.' }),
      messages: [{ role: 'user', content: 'Reply with exactly: ok' }],
      maxRetries: 0,
      timeout: 45_000,
    });
    expect(r.text.length).toBeGreaterThan(0);
  }, 60_000);

  it('serviceTier availability matrix: probe and report for this account/region', async () => {
    // tier 支持度随账号/区域动态变化,不写死预期,只验证探测机制完整并打印矩阵供人工核对。
    const matrix = await LLM.checkBedrockServiceTierSupport({ tiers: ['flex'] });
    expect(matrix.length).toBeGreaterThan(0);
    for (const row of matrix) {
      console.log(
        `[live-smoke] ${row.key} (${row.modelId}) flex=${row.flex}${row.errors ? ' err=' + JSON.stringify(row.errors) : ''}`,
      );
    }
    // 每个注册的 bedrock key 都必须有明确判定(true/false),unknown 视为探测链路故障
    const unknowns = matrix.filter((r) => r.flex === 'unknown');
    expect(unknowns).toEqual([]);
  }, 600_000);
});
