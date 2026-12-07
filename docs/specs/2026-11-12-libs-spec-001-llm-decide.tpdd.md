---
id: LIBS-SPEC-001
title: "Polymorphic LLM.decide & LLM.safeDecide for System-1 Decision Models"
status: Merged (main 9a2be5c)
efforts: 8 / 8
created: 2026-11-12
updated: 2026-11-13
---

# LIBS-SPEC-001: Polymorphic `LLM.decide` & `LLM.safeDecide` for System-1 Decision Models

## 1. Context & Goal Continuity (`[AIN-03]`, `[ARC-01]`, `[CFT-01]`)

Following Owner decisions on card `#06e5c780` (`inbound:f5487be6-646a-5793-ac84-d3767bab1360`: "单一动词入口的话可以，注意保持类型一致。") and `inbound:0a5198ef-976c-54fc-8c91-5f59744faa71` ("哦哦，那加上safe吧。"), `nestjs-libs` consolidates System-1 closed-set decision models (**TypeSafe Jev** `jev-1.14.0` / `jev-latest`, **Google Gemini Decision 1** `gemini-decision-1`, and **OpenAI Decisions API** `gpt-6-luna`) behind a single polymorphic pair (`LLM.safeDecide` + `LLM.decide`) and the `D.*` question/media/band DSL.

### Why Earlier `1b1190a~1` Failed vs. Why Polymorphic `LLM.decide` Succeeds
- **Root flaw of `1b1190a~1`**: It treated TypeSafe's vendor-specific SDK request shape (`state` + `assets`) as the universal abstraction and used lossy runtime shims (`JSON.stringify(state)`, dropping images or throwing at runtime on `box`).
- **Deep-module solution (`LLM.decide` + `LLM.safeDecide` + `D.*`)**:
  1. **Compile-time Capability Matrix (`[CFT-01]`)**: Capabilities are constrained by generic model family `M extends DecisionModelKey` at compile time (`tsc`):
     - `D.box(...)` is accepted only when `M extends 'typesafe:${string}'`.
     - `D.pdf(...)`, `D.audio(...)`, `D.video(...)`, and `D.fileUri(...)` are accepted only when `M extends 'google:${string}'`.
     - `D.image(...)` (`image/*`) is accepted across all three families (`typesafe:*`, `google:*`, `openai:*`).
  2. **100% Type Consistency with `@app/llm-core` & AI SDK v7**:
     - `DecisionModelKey`: `'typesafe:jev-1.14.0' | 'typesafe:jev-latest' | 'google:gemini-decision-1' | 'openai:gpt-6-luna'` (aligned with `model.types.ts` `google:*` / `openai:*` prefixes, physically separated from generative `LLMModelKey`).
     - JSON inputs reuse `@ai-sdk/provider`'s `JSONObject | readonly JSONValue[]`.
     - Multimodal inputs reuse `@ai-sdk/provider-utils`'s `DataContent`, `TextPart`, and `FilePart` (`mediaType` instead of custom `mimeType`).
     - Usage & billing reuse `TokenUsage` (`llm.class.ts`) and `DECISION_MODEL_PRICING` in `cost-calculator.ts` (including cached input token rates for Google `$0.006/1M` and OpenAI `$0.01/1M`, plus fixing `LLM.systemOne` `cost = null`).
  3. **Isomorphic Answer Shapes & Abstention Bands (`[AIN-03]`)**:
     - `NoulAnswer`: `{ readonly type: 'noul'; readonly probability: number }` (strips Google's symmetric `confidence = 2 * |noul - 0.5|`).
     - `ChoiceAnswer<K>`: `{ readonly type: 'choice'; readonly choice: K; readonly probabilities: Readonly<Record<K, number>>; readonly topProbability: number; readonly margin: number }`.
     - `ScoreAnswer`: `{ readonly type: 'score'; readonly score: number; readonly normalizedScore: number; readonly probabilities: readonly number[] }` (ordered array `0..k-1`, preserving exact type across `JSON.stringify` / `JSON.parse`).
     - `BoxAnswer`: `{ readonly type: 'box'; readonly box: { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number } | null; readonly confidence: number }`.
     - `D.band(answer, { low, high })` -> `'low' | 'abstain' | 'high'` (polarity-neutral) and `D.choiceBand(answer, { minProbability, minMargin })` -> `'confident' | 'abstain'`.

---

## 2. Development Promises & Implementation Slices

### Slice 1 (`LIBS-SPEC-001-S1` — 8 Story Points): Full `LLM.safeDecide` + `LLM.decide` + `D.*` DSL + Billing & Live Probe
- **DP-1 (Cost Calculator Isolation & Pricing)**:
  - Add `DECISION_MODEL_PRICING` in `features/llm/utils/cost-calculator.ts` for `typesafe:jev-1.14.0`, `typesafe:jev-latest`, `jev-1.14.0`, `jev-latest`, `jev-preview` (`$0.05/1M` input), `google:gemini-decision-1`, `gemini-decision-1` (`$0.06/1M` input, `$0.006/1M` cached input), and `openai:gpt-6-luna`, `gpt-6-luna` (`$0.10/1M` input, `$0.01/1M` cached input).
  - Do not register decision models in `LLMModelRegistry` so `LLM.generateText` / `LLM.streamText` reject decision models at compile time and runtime.
- **DP-2 (`features/llm/decide/` Deep Module & `D.*` Builders)**:
  - Implement `decide.types.ts`, `d.ts`, `decide.errors.ts`, `decide.client.ts`, and `index.ts`.
  - Compile `D.noul`, `D.choice`, `D.score`, `D.box` and multimodal inputs (`D.text`, `D.image`, `D.pdf`, `D.audio`, `D.video`, `D.fileUri`) losslessly to TypeSafe `/v1/systemone`, Google `/v1beta/decisions`, and OpenAI `/v1/decisions` over `ApiFetcher.fetch`.
- **DP-3 (`LLM.safeDecide` + `LLM.decide` & Clean Cut of `LLM.decisions`)**:
  - Expose `LLM.safeDecide` returning `ResultAsync<DecideResult<Q>, OopsError>` and `LLM.decide` delegating via `(await LLM.safeDecide(params)).match(...)`.
  - Clean Cut remove `LLM.decisions` and `features/llm/decisions/*` (`0` callers across workspace).
  - Mark `LLM.systemOne` `@deprecated` (defaulting to `'jev-latest'` and returning non-null `usage.cost`).
  - Per Owner decision `#4b843150` (`inbound:ab96772a-0607-5fd1-880d-c75ba2f82722`), `DecideParams` omits `maxRetries` and `telemetry` (aligned with `LLM.embedding` and `LLM.systemOne`) so System-1 hot-path gates fail fast via `LLM.safeDecide` without retry-loop tail latency.

---

## 3. Test Plan (`[VER-01]`, `[LEV-01~03]`)

| Test Case | Target Promise | Verification Type | Assertion Focus |
| :--- | :--- | :--- | :--- |
| **TC-1: `LLM.safeDecide` & `LLM.decide` TypeSafe Wire & Answer Normalization** | DP-2, DP-3 | Hermetic Unit (`decide.spec.ts`) | Verifies `state`, `assets` extraction from `D.image`, `TypeSafe-Danger-Zone-Images: true` & `TypeSafe-Danger-Zone-Long-Context: true` headers, and exact `NoulAnswer`, `ChoiceAnswer` (`topProbability`, `margin`), `ScoreAnswer` (`normalizedScore`, `probabilities` array), `BoxAnswer`. |
| **TC-2: Google `/v1beta/decisions` Wire, Multimodal & Symmetric Confidence Stripping** | DP-2, DP-3 | Hermetic Unit (`decide.spec.ts`) | Verifies `x-goog-api-key`, `inline_data` (`media_resolution`), `file_data` (`D.fileUri`), `D.noul` criteria compilation, stripping of redundant `confidence` on `noul`, and cached input token billing (`$0.006/1M`). |
| **TC-3: OpenAI `/v1/decisions` Wire, Record-to-Array Compilation & Refusal Block** | DP-2, DP-3 | Hermetic Unit (`decide.spec.ts`) | Verifies Record keys compiled to `name` in `questions` array (`predicate`, `choice`, `score` levels `0..k-1`), re-indexing back to Record, cached token billing (`$0.01/1M`), and `type: 'refusal'` -> `Oops.Block`. |
| **TC-4: Polarity-Neutral Abstention Bands (`D.band` & `D.choiceBand`) & JSON Round-Trip** | DP-2 | Hermetic Unit (`decide.spec.ts`) | Verifies boundary values for `D.band` (`low`, `abstain`, `high`), `D.choiceBand` (`confident`, `abstain`), and `JSON.parse(JSON.stringify(scoreAnswer))` structural equality. |
| **TC-5: Error Classification & `safeDecide` Neverthrow Boundary** | DP-1, DP-3 | Hermetic Unit (`decide.spec.ts`) | Verifies `402`/`429` -> `Oops.Block.AIModelRateLimited`, Google `400` safety block -> `Oops.Block` vs invalid argument -> `Oops.Validation`, `safeDecide` resolves `Err(OopsError)` while `decide` throws `OopsError`. |
| **TC-6: Compile-Time Capability Matrix (`@ts-expect-error`)** | DP-2 | `bun run typecheck` (`decide.spec.ts`) | Proves `D.box` on `google:*`/`openai:*` fails `tsc`, and `D.pdf`/`D.audio`/`D.video`/`D.fileUri` on `typesafe:*`/`openai:*` fails `tsc`. |
| **TC-7: Live End-to-End 3-Provider Probe** | DP-1, DP-2, DP-3 | Live Integration (`decide.spec.live.ts`) | Real network calls via Doppler `personal-dev` against `typesafe:jev-1.14.0`, `google:gemini-decision-1`, and `openai:gpt-6-luna`. |

---

## 4. Review Triage & 去向 (`[CDX-01~05]`, `[SCP-03]`)

| Finding ID | Location | `CDX-02` Controlled Class | `CDX-05` Impact Radius | `review-triage` Disposition | Trade-off / Action & Reopen Condition (`偵測`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `discussion_r4549863163` (1 of 4) | `features/llm/decide/decide.types.ts:317-343` (`DecideParams.maxRetries` / `telemetry`) | `self_inflicted_regression` (機制自造) | `Q4_local_reversible` (局部可逆，`0` 線上故障，`debt-only`) | Resolved (`#4b843150` Option A Clean Cut in `1fe1584`) | Removed `2 of 8` unused fields (`maxRetries` and `telemetry`) from `DecideParams` to align with `LLM.embedding` and `LLM.systemOne`. |
| `F2` (2 of 4) | `features/llm/decide/decide.errors.ts:69-145` (`isSafetyBlockedPayload` & `normalizeDecisionError`) | `true_blind_spot` (真盲區，`[AIN-01]` 字面詞表反模式) | `Q4_local_reversible` (局部可逆，`0` 線上故障，`debt-only`) | Resolved (`#00597d6e` Option A Clean Cut) | Deleted `SAFETY_BLOCK_PATTERN` regex wordlist and free-text/serialized-body regex matching; classify `AI03` (`SafetyBlocked`) strictly from structured protocol fields (`code`/`type === 'content_policy_violation'`, `block_reason`, `promptFeedback.blockReason`, `error.status`, `error.details[].reason`) and timeout from `error.name`. |
| `F3` (3 of 4) | `features/llm/decide/decide.client.ts:461-600` (`normalizeProviderAnswer`, `computeChoiceAnswer`, `normalizeScoreProbabilities`) | `true_blind_spot` (真盲區，`[CFT-01]` 靜默假名義 fallback) | `Q4_local_reversible` (局部可逆，`0` 線上故障，`debt-only`) | Resolved (`#00597d6e` Option A Clean Cut) | Removed silent `: 0` and first-key fallbacks; fail fast with `Oops.Panic.ExternalService(provider, ...)` (`GN10`) when upstream decision responses omit required fields or return non-finite numbers. |
| `discussion_r4549863171` / `F4` (4 of 4) | `features/llm/decide/d.ts` & `features/llm/decide/decide.client.ts:63-118` (`DECISION_PART_BRAND` & `isDecisionInputPartArray`) | `true_blind_spot` (真盲區，`[CFT-01]` 結構陣列與多模態歧義) | `Q4_local_reversible` (局部可逆，`0` 線上故障，`debt-only`) | Resolved (`#00597d6e` Option A Clean Cut) | Stamped `D.text`, `D.image`, `D.pdf`, `D.audio`, `D.video`, `D.fileUri` with non-enumerable `DECISION_PART_BRAND` symbol and validated `input.every(isSingleDecisionInputPart)` with closed key sets so domain JSON arrays (`[{ type: 'file', id: 'doc_1' }]`, `[{ type: 'text', text: 'x' }, { type: 'event', value: 1 }]`) are serialized as JSON state. |
