/**
 * Compares the registered OpenRouter models with OpenRouter's public catalog. Free and needs no key; it does need the network, so it is not
 * part of `bun test`. `.github/workflows/openrouter-catalog.yml` runs it weekly and on pull requests that change the registry.
 *
 * It exists because both faults were found by failing calls: a model that rejects `thinking: 'none'` was registered as if it
 * accepted it (HTTP 400 on every call), and a model still used as a default had left the catalog.
 *
 * Not covered: prices (`cost-calculator.ts`), other providers, and models a service registers itself.
 */
import 'reflect-metadata';

import { getModel, getModelsByProvider } from './model.types';

import { beforeAll, describe, expect, it } from 'bun:test';
import { z } from 'zod';

import type { LLMModelKey } from './model.types';

const API = 'https://openrouter.ai/api/v1';
const EXPIRY_NOTICE_DAYS = 30;
const CatalogModelSchema = z.object({
  id: z.string(),
  expiration_date: z.string().nullish(),
  reasoning: z.object({ mandatory: z.boolean().nullish() }).nullish(),
  architecture: z.object({ input_modalities: z.array(z.string()).nullish() }).nullish(),
});
type CatalogModel = z.infer<typeof CatalogModelSchema>;

/** `:nitro` and `:floor` select a routing order, so the catalog lists only the model without them. */
const catalogId = (modelId: string) => modelId.replace(/:(nitro|floor)$/, '');

const catalog = new Map<string, CatalogModel>();
const registered = getModelsByProvider('openrouter').map((key) => ({ key, config: getModel(key as LLMModelKey) }));

beforeAll(async () => {
  const response = await fetch(`${API}/models`, { signal: AbortSignal.timeout(30_000) });
  const { data } = z.object({ data: z.array(CatalogModelSchema).min(100) }).parse(await response.json());
  for (const model of data) catalog.set(model.id, model);

  // An alias such as `qwen/qwen3.8-max` is not listed, but its endpoints page names the model it stands for
  for (const id of new Set(registered.map(({ config }) => catalogId(config.modelId)))) {
    if (catalog.has(id)) continue;
    const page = await fetch(`${API}/models/${id}/endpoints`, { signal: AbortSignal.timeout(30_000) });
    if (page.status === 404) continue;
    const target = z.object({ data: z.object({ id: z.string() }) }).parse(await page.json()).data.id;
    const model = catalog.get(target);
    if (model) catalog.set(id, model);
  }
}, 120_000);

describe('registered OpenRouter models against the public catalog', () => {
  it('marks exactly the models that cannot stop reasoning', () => {
    const wrong = registered.flatMap(({ key, config }) => {
      const model = catalog.get(catalogId(config.modelId));
      if (!model || Boolean(model.reasoning?.mandatory) === Boolean(config.reasoningRequired)) return [];
      return [`${key}: catalog mandatory=${model.reasoning?.mandatory}, reasoningRequired=${config.reasoningRequired}`];
    });
    expect(wrong).toEqual([]);
  });

  it('marks as deprecated every model that has left the catalog or leaves it within 30 days', () => {
    const limit = Date.now() + EXPIRY_NOTICE_DAYS * 86_400_000;
    const unmarked = registered.flatMap(({ key, config }) => {
      if (config.deprecated) return [];
      const model = catalog.get(catalogId(config.modelId));
      if (!model) return [`${key}: not in the catalog`];
      return model.expiration_date && Date.parse(model.expiration_date) <= limit
        ? [`${key}: leaves on ${model.expiration_date}`]
        : [];
    });
    expect(unmarked).toEqual([]);
  });

  it('matches imageInput with the catalog input_modalities', () => {
    let checked = 0;
    const wrong = registered.flatMap(({ key, config }) => {
      const modalities = catalog.get(catalogId(config.modelId))?.architecture?.input_modalities;
      if (!modalities?.length) return [];
      checked += 1;
      if (modalities.includes('image') === config.imageInput) return [];
      return [`${key}: catalog input_modalities=${modalities.join('+')}, imageInput=${config.imageInput}`];
    });
    expect(checked).toBeGreaterThan(0);
    expect(wrong).toEqual([]);
  });
});
