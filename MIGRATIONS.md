# Migrations

## A dropped connection now goes to its fallback

`?fallback=` did not apply to an `APICallError` without an HTTP status, which is what a reset or refused connection produces
(`ECONNRESET`, `ETIMEDOUT`, `ConnectionClosed`, …), so the call failed although a fallback was configured.

- **`isRetryableError` returns `true`** for such transport failures, wrapped or not. A cancelled call still never falls back.
- **`generateText` and `generateObject` start over on the fallback**, as they already do for 429 and 5xx. If a tool step had finished, that tool can run again.
- **Not covered:** a connection lost while reading a 200 response keeps its status and does not fall back.
- **Nothing changes without a fallback:** the call fails as before.

## A refused decision question is an answer, not an error

`LLM.decide` / `LLM.safeDecide` on `openai:*` used to fail the whole call with `AI03` when the model refused one question. That question's answer is now `{ type: 'refusal', reason? }` and the other questions are answered normally. `openrouter:*` behaves the same way.

- **`D.band` / `D.choiceBand`** accept a `RefusalAnswer` and return `'abstain'`.
- **Types:** answers from `openai:*`, `openrouter:*`, and a model typed as the whole `DecisionModelKey` include `RefusalAnswer`. `typesafe:*` and `google:*` are unchanged.
- **Multimodal parts must be built with `D.*`.** An array of plain `{ type: 'text' | 'file' }` objects is no longer guessed to be parts; it is sent as your JSON.
- **Responses are checked**, for all four providers, against that provider's own answer shape. A reply now fails with `Oops.Panic.ExternalService` when:
  - the answers, the choice options or the score levels are not exactly the ones asked for: one is missing, extra or listed twice. Extra ones used to be ignored.
  - an answer lacks its `type`, has another one, or carries another type's value field; a refusal carries a value or a `confidence`.
  - a probability, `confidence`, score or box edge is out of range, a score `legend` does not match the levels, or `model` or a token count is malformed. An optional field that is sent has to be valid; `null` is not the same as leaving it out, except for TypeSafe's `box` and `usage.input_tokens`.
  - it uses one of these forms, which were accepted before: TypeSafe level probabilities as a list, or a box answer without `box`; a Google noul as `probability` instead of `noul`; OpenAI's `decisions` list, a `noul` type, or a score level without both `value` and a matching `label`.

### Migrating

- Callers that read `probability`, `choice` or `score` from an `openai:*` answer must first check `type !== 'refusal'`.
- Callers that relied on an `AI03` error to stop on a refusal must handle the refusal answer; `AI03` is still raised when a whole request is blocked.
- Callers that wrote part objects by hand use `D.text`, `D.image`, `D.pdf`, `D.audio`, `D.video` or `D.fileUri`.

## `isFixedOffsetZone` matches the IANA fixed-offset names only

`isFixedOffsetZone` (`@app/utils/utc-offset`) now matches exactly the names whose offset never changes.

- **Now `true`:** 12 zero-offset names: `GMT0`, `GMT+0`, `GMT-0`, `UCT`, `Universal`, `Zulu`, `Greenwich`, `Etc/GMT0`, `Etc/UCT`, `Etc/Universal`, `Etc/Zulu` and `Etc/Greenwich`. `UTC`, `GMT`, `Etc/UTC`, `Etc/GMT`, `Etc/GMT+0` and `Etc/GMT-0` already matched.
- **Now `false`:** names outside IANA that used to match, such as `Etc/GMT+13`, `Etc/GMT-15` and `Etc/GMT+08`. `Temporal` rejects them as time zones.
- **Unchanged:** `EST`, `MST` and `HST` stay `false`; in current tzdata they are links to places whose offsets have changed.

### Migrating

- Nothing to change unless a caller relied on an out-of-range or zero-padded `Etc/GMT±N` name returning `true`.

## `@SchemaGqlType()` is now required on `createSchemaInputType()` / `createSchemaArgsType()` subclasses, and `@nestjs/graphql` requires `^14.3.0`

Subclasses of `createSchemaInputType()` and `createSchemaArgsType()` no longer auto-promote through `@nestjs/graphql`'s private storage (`GqlLazyMetadataStorageHost` / `TypeMetadataStorage`). Instead, annotate every concrete subclass explicitly with `@SchemaGqlType()` from `@app/nest/contract` (or `@app/nest/contract/schema-gql`).

- **Peer dependency upgrade (`^14.3.0`):** `peerDependencies["@nestjs/graphql"]` is now `"^14.3.0"` (dropping `14.2.x`, where mapped types such as `PartialType` / `PickType` / `OmitType` could drop field `@deprecated` reasons). Consumers that pin this library via git submodule must upgrade `@nestjs/graphql` to `^14.3.0` **in the same commit** as advancing the submodule pointer — especially repos previously pinned below `14.3.0` (such as `danielwii/modx` at `~14.2.2`).
- **Before / After:**

  ```ts
  // Before
  export class CreateArticleInput extends createSchemaInputType(CreateArticleSchema, 'CreateArticleInput') {}
  export class SearchArticleArgs extends createSchemaArgsType(SearchArticleSchema) {}

  // After
  @SchemaGqlType()
  export class CreateArticleInput extends createSchemaInputType(CreateArticleSchema, 'CreateArticleInput') {}

  @SchemaGqlType()
  export class SearchArticleArgs extends createSchemaArgsType(SearchArticleSchema) {}
  ```

- **Fail-Fast rules:**
  - Every nested `InputType` subclass must carry `@SchemaGqlType()` before any parent `createSchemaInputType()` references its schema (otherwise the parent factory throws `TypeError`).
  - Applying `@SchemaGqlType()` to a non-factory class throws `TypeError`.
  - Applying `@SchemaGqlType()` twice on the same class, or on two subclasses sharing one factory host class, throws `Error`.
  - Placing `@InputType()` or `@ArgsType()` **below** `@SchemaGqlType()` throws `Error` before `@SchemaGqlType()` registers its own fields or type metadata (TypeScript evaluates class decorators bottom-up).
- **Known limitation (outer decorator stacking):** Placing `@InputType('Other')` or `@ArgsType()` **above** `@SchemaGqlType()` runs after `@SchemaGqlType()` returns and overwrites the metadata in place via `@nestjs/graphql`'s `replaceOrPush` (for example silently renaming the GraphQL input type). The inner decorator cannot intercept it, so do not stack `@InputType()` or `@ArgsType()` above `@SchemaGqlType()`.
- **Mapped types:** Official `@nestjs/graphql` `PartialType`, `PickType`, and `OmitType` subclasses extending a `@SchemaGqlType()`-decorated input class preserve fields and `@deprecated(reason: ...)` on `@nestjs/graphql@^14.3.0`.

## `AppConfigure.sync()` now resets cleared or deleted database overrides to the startup baseline

Previously, `AppConfigure.syncFromDB` skipped fields whose stored value was `null`, blank (for non-`string` formats), or deleted, leaving
the previous database override in `vars` and `SysEnv` until restart. It also turned invalid JSON into `null` and counted it as missing.

- **`AppConfigure.sync()`** now passes `baseline: this.originalVars`, taking the same startup baseline source as
  `createEnvConfig().sync()` (startup environment values taking precedence over declared defaults). When scope resolution
  (`scoped → shared`) finds no effective database override, `vars` and `SysEnv` return to the baseline value and
  `stats.runtimeOverridesReset` is incremented (idempotent when unchanged). A stored value counts as no override when it is `null`,
  or blank / JSON `null` for non-`string` formats, or its row is gone. Deleting only the project row while a shared row still holds a
  value falls back to the shared value first (the existing `scoped → shared` priority). An explicit empty string `''` on a
  `format: 'string'` field remains a valid override.
- **Invalid JSON and invalid values remain Safe-Reject:** malformed JSON now increments `stats.runtimeInvalidDBValue` and keeps the
  previous effective value instead of counting as missing or resetting to baseline.
- **Static `AppConfigure.syncFromDB()` callers** keep the existing skip behavior unless they pass `options.baseline`.
  `declaredDefaults` remains purely code-declared defaults for metadata writes and conflict detection.

## `reason=minimal`, and several Gemini routes now default to `minimal`

`ThinkingEffort` and `?reason=` accept `minimal`. A model that does not support it is raised to its default effort (`low`) instead of
failing. With no reason (or `reason=none`), these routes now send `minimal` where they sent `low`: `google:gemini-helium`,
`openrouter:gemini-helium`, and OpenRouter `gemini-3.5-flash`, `gemini-3.5-flash-lite`, `gemini-3.6-flash`. `vertex:` and
`vertex-global:` routes are unchanged.

**Check `buildOpenRouterRequest` specs.** One request carries one effort, so a spec whose primary is one of the models above now throws
when any fallback does not support `minimal`. That is most models, not only newer Gemini ones: `gemini-4-neon`, `gemini-3.8-flash`,
`claude-sonnet-5`, `gpt-6-luna`, `grok-4.5`, `glm-5.3-flash` and `gemma-4-31b-it` were all accepted before and are refused now. Add
`?reason=low` to keep the chain.

## `ModelConfig.imageInput` is required

Every registered model now states whether it accepts image input. A `registerModel` call without it no longer type-checks, and at
runtime throws `Oops.Panic.Config` (`oopsCode: 'GN11'`).

```ts
registerModel('moonshot:kimi-k2', { provider: 'moonshot', modelId: 'kimi-k2', imageInput: false });
```

Two functions read the fact, so callers can drop hand-written lists of models that see images:

- `supportsImageInput(spec)` is `true` only when the primary model and every `fallback` are registered and accept images. Unknown keys
  and removed parameters return `false`; `DEFAULT_LLM_MODEL` is never substituted.
- `filterImageInputModelSpec(spec)` returns a spec that keeps only the image-capable fallbacks, plus the dropped ones, or `null` when the
  primary model cannot take images.
- Both refuse any known parameter given more than once, an `openrouter.routing` name that is not registered (register it with
  `registerOpenRouterRoutingProfile` first), and any value that `parseModelSpec` would warn about and ignore. The query string returned by
  `filterImageInputModelSpec` is percent-encoded.

## Internal, config, and upstream Decision 400/422 errors are now `Oops.Panic` (500) instead of `Oops.Validation` (400)

21 call sites inside this library previously threw `Oops.Validation` (HTTP `400`, `0x0101GN01`, echoing internal/provider English text into
`userMessage`) for configuration errors, programmer invariant violations, or upstream Decision API HTTP `400`/`422` rejections:

- **Configuration failures (`Oops.Panic.Config`, HTTP `500`, `0x0402GN11`, `服务配置异常，请联系管理员`)**:
  `env/src/schema-config-sync.ts` (3 sites: format mismatch, invalid JSON, schema snapshot rejected) and `nest/src/boot/bootstrap.ts`
  (`missingSchema: 'reject'` on DTOs without a bound Standard Schema).
- **Internal caller/invariant violations (`Oops.Panic.Invariant`, HTTP `500`, `0x0403GN08`, `系统内部状态异常，请稍后重试`)**:
  `utils/src/prompt.ts` (`formatLocalDateTime` missing/invalid timezone), `features/llm/batch/llm-batch.class.ts` (all 6 sites: empty model,
  invalid batch params, duplicate `custom_id`, empty `batchId` in `get`/`cancel`, non-completed batch in `getResults`), `features/llm/decide/d.ts`
  (`D.band` / `D.choiceBand` invalid thresholds), `features/llm/decide/decide.client.ts` (6 sites: unsupported binary `DataContent`, `fileUri` on
  TypeSafe/OpenAI, unsupported question type on Google/OpenAI, empty `questions`), and `features/llm/decide/decide.errors.ts`
  (`resolveDecisionProvider` unsupported model key).
- **Upstream Decision API non-safety HTTP `400`/`422` rejections (`Oops.Panic.AIModelError`, HTTP `500`, `0x0305AI01`, `服务暂时不可用，请稍后重试`)**:
  `classifyDecideError` now preserves the original `DecideHttpError` in `cause`, removes raw `extractErrorDetail` across all `DecideHttpError`
  statuses (`401`/`403`, `400`/`422` safety & non-safety, `408`/`504`, `5xx`), and writes only allowlisted diagnostics into `internalDetails`.
  `extractSanitizedApiErrorDiagnostics()` now unwraps `DecideHttpError` (extracting `statusCode`, `providerName`, and valid allowlisted
  `errorCode`/`errorType` when present in the upstream payload; absent fields are omitted, never synthesized).
- **Retained HTTP `400` (`Oops.Validation`)**: `googleDecisionContentType` keeps HTTP `400` with neutral Chinese `userMessage`
  (`不支持该文件格式，请更换后重试`) and English media-type detail in `internalDetails`; `ZodValidationPipe` and GraphQL cursor decoding are unchanged.

### Consumer impact & upgrade notes

- **HTTP / GraphQL / gRPC status shift**: callers previously matching `Oops.Block` / HTTP `400` / `0x0101GN01` on these 21 paths now observe
  `Oops.Panic` / HTTP `500` (`0x0402GN11`, `0x0403GN08`, or `0x0305AI01`). Over gRPC (`GrpcExceptionFilter`), status maps from
  `INVALID_ARGUMENT` to `INTERNAL`.
- **Exception filter Sentry reporting**: NestJS exception filters (`AnyExceptionFilter` / `GrpcExceptionFilter`) now report these 5xx `Oops.Panic`
  errors to Sentry (previously skipped at 4xx). Inside `LLM.decide`, `LLM.logError` already reported caught failures to Sentry unconditionally;
  Sentry tags `llm.status_code`, `llm.upstream_provider`, and (when present) `llm.error_code` / `llm.error_type` are now populated from `DecideHttpError`.
- **Consumers inspecting Decision error status/type**: `err.cause` is a `DecideHttpError` whose `status` remains the upstream `400`/`422`.
  Switch local diagnostics adapters that previously read outer `err.httpStatus` or parsed `err.internalDetails` JSON to call
  `extractSanitizedApiErrorDiagnostics(err)`. For retry policies that check `cause.status` after message keywords, verified error types such as
  `max_tokens_exceeded` remain non-retryable (`cause.status = 400/422`), while policies that match keywords such as `network`/`timeout` before
  checking status still follow their keyword rules.

## New `languagePolicy: 'fixed-dialogue'` option in `PromptBuilder`

`PromptLanguagePolicy` now accepts `'fixed-dialogue'` alongside `'dialogue'` (default) and `'system-output'`. It locks user-facing replies
to the configured language regardless of structured inputs, field names, or stored records in the context.

- **`language` is required and non-blank:** both `PromptBuilder.from(...)` and `new PromptBuilder(...).language(lang, 'fixed-dialogue').build()`
  trim `language` and throw `Oops.Panic.Config` (`oopsCode: 'GN11'`) when it is omitted, empty, or whitespace-only.
- **`languageStanding` is ignored** under `'fixed-dialogue'` so the fixed policy stays the single source of truth.
- **Backward compatible:** existing `'dialogue'` (including omitted `languagePolicy`) and `'system-output'` outputs are byte-for-byte unchanged.

## `@LocalOnly()` no longer trusts `X-Forwarded-For`

The guard read `req.ip`, which `bootstrap()` lets a proxy set, so a caller that reached the process directly could claim to be local. It now
looks at the source of the connection and refuses every request that carries `X-Forwarded-For`. `kubectl port-forward` and `kubectl exec`
work as before. A local development proxy that adds the header is refused; call the service port directly.

## New `scripts/check-modx-files.ts` for products that install modx addons

`bun libs/scripts/check-modx-files.ts` fails when a file that a modx addon owns was edited or deleted. Add it to the product's CI once
`modx.json` contains `fileHashes`. Addons installed before that are reported as unprotected and do not fail.

## A model the provider no longer serves (404) now goes to its fallback

`?fallback=` did not apply to HTTP 404, which is what a withdrawn model answers, so the call failed although a fallback was configured.

- **The fallback answers now,** and the withdrawn model is not asked twice in one call. `[LLM:fallback]` is logged as an `error` with
  `is not served`: every call pays for a failed request until someone changes the model. The remedy is the setting, not the fallback.
- **Not in these cases, as before:** `generateText` after a step has finished (starting over could run a tool twice), and a step whose
  `prepareStep` names its own model. In streamed calls a `prepareStep` that returns `llm` replaces the whole chain, also as before.
- **Nothing changes without a fallback:** the call fails as before.
- **`isRetryableError` returns `true` for 404.** It means "another model may succeed", not "ask again".

## A deprecated model that is still in use is logged

The first time a process resolves a model marked `deprecated`, `getModel` logs a warning: `model "…" is deprecated and still in use`. Nothing
else changes. The model may leave its provider; change the setting that names it, in `sys_app_settings` or in the code default.

Newly marked: `vertex:gemini-2.5-flash-lite` (retired on 2026-10-20; OpenRouter and the Gemini API still serve it) and
`gemini-3.6-flash` on Vertex and OpenRouter (2027-01-28). Google names `gemini-3.5-flash-lite` and `gemini-4-hydrogen` as replacements.

## Five OpenRouter models now think at `low` when a call asks for no thinking

`openrouter:gpt-6.2-sol`, `gemini-helium`, `gemini-4-hydrogen`, `gemini-4-neon` and `gemini-4-carbon` (and their full names) cannot stop
reasoning, according to OpenRouter's public catalog. They were registered as if they could, so `thinking: 'none'`, the default, was sent.

- **`none` becomes `low`,** as for the other models of this kind. Expect reasoning tokens and a longer first response.
- **`buildOpenRouterRequest` refuses** a spec that has one of them as fallback with `reason=none`.
- **Gone from OpenRouter, now `deprecated`:** `claude-4-sonnet`, `step-3.5-flash`, `kimi-k2-thinking`; `gemini-2.5-flash` already was. A
  service that still names one of these four gets an error on every call. Search code and the config table, and choose another model.

## An Oops error's `message` no longer contains the sentence for the user

`userMessage` is only for the user. `Error.message` goes to logs, error tracking and traces, and the sentence often quotes what the user
typed. Without `internalDetails`, `message` and `getInternalDetails()` are now the combined code (`0x0504LIST_TAG_STALE`) instead of
`userMessage`. The exception filters log code, `internalDetails` (or `-`) and route. What a caller receives is unchanged, except that 17
checks inside this library (configuration, `LLM.decide`, batch, prompt timezone) now also send their text as `internalDetails` over gRPC.

- **Code that shows an Oops to someone, or gives it to a model, by reading `message` has to read `userMessage`.** This includes
  `getErrorMessage(error)` and `String(error)`. It applies to errors received over gRPC without `internalDetails`: an `Oops` thrown without
  them, `new HttpException('text', status)` and 5xx framework exceptions. `BadRequestException('text')` and its siblings do carry the text.
  Search for text returned from tool calls first: a model that reads `0x0504LIST_TAG_STALE` does not know what to change.
- **`Oops.Validation(message)` logs only `0x0101GN01`.** Pass the reason as the second argument when the log needs it. Do not put
  what a user typed into `internalDetails`: it is logged.
- **Tests that compare the sentence with `toThrow('…')` turn red.** Compare `userMessage` or `oopsCode`.
- **The gRPC filter logs a Panic's stack in the field `stack`,** not in the message, so the development console does not print it.
- **Error tracking may group these errors anew once** in a service that sends the error text. With the `instrument.ts` of this library
  events carry no error text, so nothing changes.

## A model spec with an unregistered fallback no longer starts

- **`isModelSpecValid`, `LLMModelSpecSchema`, `validateModelKey` and `validateModelSpec` now check every `fallback=` model.** An unknown
  one was skipped with a warning, so the service ran without the fallback it asked for. In api mode `bootstrap()` now refuses to start and
  names it; grpc and scheduler modes do not run this check, as before. Before upgrading, check the model specs in code and in the
  config table. A call at run time still skips it.
- **New `buildOpenRouterRequest(spec)`** (`@app/features/llm/clients/openrouter-request`) for a service that calls OpenRouter without the AI
  SDK: it returns `model`, `models`, `reasoning` and `provider`, with `data_collection: 'deny'`. As in `LLM.*`, an omitted `reason` means
  `none`. Unlike `LLM.*` (which resolves reasoning per fallback), a single OpenRouter request carries one `reasoning` value, so a spec whose
  primary uses `none` and whose fallback requires reasoning is refused until a non-`none` reasoning level is specified explicitly (for
  example `reason=low` as the lowest supported value; `medium` and `high` are also accepted). Delete hand-written equivalents.
- **The routing-profile functions moved** from `clients/openrouter.client` to `clients/openrouter-request`. Imports from `@app/features/llm`
  are unaffected.

## `PromptBuilder` names the configured language and asks for the matching script

- **`language` is rendered as an English name.** `zh-Hans` becomes `Simplified Chinese`, `zh-TW` becomes `Traditional Chinese (zh-Hant-TW)`,
  `en` becomes `English`. Text that is not a valid tag (`中文`), and bare `zh`, are rendered as before. Tests or snapshots that contain
  the raw tag have to be updated.
- **The dialogue policy also covers the script:** answer Traditional Chinese in Traditional and Simplified in Simplified. The
  configured-language sentence still triggers on `"no clear language signal"` and adds a script rule (`"If the message is in that language
  but its script is unclear, use the script named here."`); the sentences about explicit requests and the standing request now say
  `"language and script"`. A product rule
  that says the same can go; a rule that forces the script of the question contradicts `Honor explicit requests` and has to go.
- **New `@app/utils/locale`:** `canonicalizeLocaleTag`, `resolveDisplayLocale`, `formatPromptLanguageLabel`, `DISPLAY_LOCALES`, `DEFAULT_LOCALE`. Bare `zh` is refused, not guessed.

## `AnyExceptionFilter` decides what a user may read before translating it

Every HTTP and GraphQL error response now takes its text from `toPublicError` (`@app/nest/exceptions/public-error`):

| Error | Text a user gets |
| --- | --- |
| this service's `Oops` / `Oops.Block` / `Oops.Panic` | its `userMessage`, as before; blank becomes the category's preset (was `Internal server error`) |
| Nest `HttpException` family | a preset chosen by HTTP status, unless the product lists the sentence (below) |
| `ZodError`, Prisma, `FetchError` | the category's preset (was a fixed English sentence) |
| anything else | `Internal server error`, as before |

The error code, HTTP status, response shape and gRPC payloads are unchanged. In the `errors` field, shape, `path` and `code` are
unchanged and each sentence becomes the one shown in `message`. The replaced text is still logged, now with `route=`.

- **Presets are Chinese source sentences** (`PRESET_SOURCE_BY_KEY`); translations belong to the product's i18n catalog.
- **A service without an i18n addon answers framework exceptions in Chinese instead of English,** including an unknown route
  (`Cannot GET /x`) and a malformed or invalid request. This is intended. Before upgrading, check that no caller compares those texts;
  codes and HTTP statuses are the same.
- **Validation errors no longer name the field in their text.** `ValidationPipe` (class-validator) puts the field name only inside its
  English sentences, so `errors: ['name must be a string', …]` becomes the same user sentence once per entry. The default
  schema pipe joins the path into the sentence too. A form that marks the failing field needs the issues themselves, whose `path` and
  `code` are kept: `standardSchemaValidationPipe: { exceptionFactory: (issues) => new BadRequestException(issues) }`. The original
  sentences are in the log line of the request.
- **`errors` carries a string, a list of strings, or issues with a `message`.** An object without a `message`, such as class-validator's
  `ValidationError` or `z.flattenError()`, is sent as `{ message }` only; the log records only field names (`property=…` or `fieldErrors=[…]`,
  or top-level key names for other shapes) and never the rejected input values.
- **Upgrade the modx i18n addon to 0.4.0 or later in the same change.** An older addon does not know `fallbackKey` and returns the Chinese
  preset to every user, and so does a product's own `I18nService`. Such a product stays on `eef03a85` until 0.4.0 is on modx `main`.
- **To keep a framework exception's own sentence,** expose `publicMessagePolicy` on the service registered as `'I18nService'`:
  `fixed` for sentences written in code (exact match, still subject to language), `verbatim` for text a client compares.
- **Routes a device calls:** put `@VerbatimErrors()` (`@app/nest/exceptions/verbatim-errors`) on the controller or handler to send error texts
  as thrown. Exceptions thrown by a guard are not covered.
- **`I18N_EXCEPTION_ENABLED` now governs dynamic translation only,** for a service that declares `supportsStaticOnly: true`: when off, the
  filter still calls it with `staticOnly: true`, and it must not touch the database or a model. A service that does not declare it is
  not called while the switch is off, as before.
- **`II18nService.translateErrorMessage`** must return text its `targetLanguage` reader can read: the source only when its language is known
  to match (`sourceLocale`, else the product's declaration), otherwise the translation of `fallbackKey`.

## Metrics and logs are no longer exported unless you ask for it

`instrument.ts` left NodeSDK's metric and log exporters at their defaults, which send to `http://localhost:4318` (or to
`OTEL_EXPORTER_OTLP_ENDPOINT`) as soon as any library records a metric or a log. With nothing listening there, `flushOtel()` retried for
seconds at shutdown. Both are now off.

- **To export them,** set the standard `OTEL_METRICS_EXPORTER` / `OTEL_LOGS_EXPORTER` (`otlp`, `console`, …).
- **What can stop arriving:** a collector behind `OTEL_EXPORTER_OTLP_ENDPOINT` that received metrics or logs without either variable set.
- Traces are unchanged.

## `@nestjs/graphql` must stay below 14.3.0 (superseded)

Superseded by the `@SchemaGqlType()` migration at the top of this file. Now that subclasses register metadata through public decorators instead of private storage promotion, the peer range is `^14.3.0` (upgrade `@nestjs/graphql` and add `@SchemaGqlType()` together when bumping this library).

## `LLM_FETCH_VERBOSE` is removed: it printed API keys to stderr

With `LLM_FETCH_VERBOSE` on, `ApiFetcher.fetch` turned on Bun's verbose fetch output, which writes `x-goog-api-key`, `api-key`,
`x-api-key`, the query string and `set-cookie` to stderr in clear text (only `Authorization: Bearer` is masked). The setting is gone
and `ApiFetcher.fetch` always passes `verbose: false`, so neither a caller nor `BUN_CONFIG_VERBOSE_FETCH` can turn that output on.

- **Before upgrading, on every environment where it was ever on:** turn it off, check that the output stopped, then rotate the provider
  keys that process used. The keys stay in the log store until its retention ends.
- **Leftovers are harmless:** an `LLM_FETCH_VERBOSE` environment variable or `sys_app_settings` row is ignored. Remove the name from
  specs that list the base settings.
- **Diagnosing a provider connection:** each call logs `#fetch done` (debug) with status and duration, or `#fetch failed` (info)
  with the error class and code. These lines and the existing `#fetch` line name the host only: `url=` became `host=` and
  `contentType=` is gone, because a path or a caller-supplied header can carry a credential.
- `BUN_CONFIG_VERBOSE_FETCH` still affects requests that do not go through `ApiFetcher`. Do not set it in a deployed environment.

## A `@DatabaseField` without an initializer is managed in every process

`@DatabaseField() FOO?: string;` on an `AbstractEnvironmentVariables` subclass was managed only in a process whose environment supplied
`FOO`. Every other process ignored its database value and marked its row deprecated. The declaration alone now decides, so such a field
behaves like one written `FOO?: string = undefined;`.

- **What can change:** a database value that was ignored takes effect after upgrading. Before upgrading, look for `@DatabaseField` fields
  without an initializer and check their rows in `sys_app_settings`. Separately, base `@DatabaseField` settings with initializers (such as
  `AI_LLM_TIMEOUT_MS` and `AI_LLM_MAX_RETRIES`) are now propagated from consumer `AppEnvs` / `createEnvConfig().vars` into `SysEnv` during
  sync, so check their `sys_app_settings` rows too if a database override exists.
- `createEnvConfig` schemas were never affected.

## Settings sync stores the declared default in `default_value`, never an environment value

`AppConfigure.sync()` and `createEnvConfig().sync()` used to write the value resolved at startup, environment included, into
`sys_app_settings.default_value`. A secret injected through the environment reached the table in clear text, and two processes of one
service with different environments rewrote each other's row on every sync. Both now write what the code declares (the class
initializer, else the schema default); a field that declares none stores `NULL` when its row is created.

- **No code change needed.** Runtime values (`vars`) and the precedence of database values are unchanged.
- **First sync after upgrading** rewrites `default_value` once, for rows the service owns whose stored value is not the declared one.
- **Not cleaned up:** a row whose field declares no default keeps the `default_value` an older version wrote. If that was a secret,
  clear it in the database and rotate it.

## `@langfuse/otel` peer bumped to `^6.2.0` (requires Langfuse Server `>= v4.59.0`)

`package.json` bumps `peerDependencies["@langfuse/otel"]` and `devDependencies["@langfuse/otel"]` from `4.6.1` to `^6.2.0` now that self-hosted Langfuse Server runs `v4.99.0`.

- **Server prerequisite:** `@langfuse/otel` `>= 5.x` exports spans with `x-langfuse-ingestion-version: 4` and defaults `compression` to `"gzip"`, which requires Langfuse Server `>= v4.59.0` (with `LANGFUSE_MIGRATION_V4_WRITE_MODE=dual` or `events_only` enabled). Consumer apps on older Langfuse v3 servers must stay on `@langfuse/otel@^4.6.1`.
- **`shouldExportSpan` lifecycle:** `@langfuse/otel` v5+ invokes `shouldExportSpan` on both `onStart()` (for app-root classification before trace attributes are attached) and `onEnd()` (for export filtering). `instrument.ts` gates the debug export log with `span.ended !== false` so each exported span logs once with its final `hasTraceInput` / `hasTraceName` attributes.
- **OpenTelemetry remains v2:** `@langfuse/otel@6.2.0` (`@opentelemetry/core@^2.0.1`, `@opentelemetry/sdk-trace-base@^2.0.1`, `@opentelemetry/exporter-trace-otlp-http >=0.202.0 <0.300.0`) and `@ai-sdk/otel` (`@opentelemetry/api@1.9.1`) still depend on OTel v2, so all `@opentelemetry/*` packages stay pinned on `1.9.1` / `2.12.x` / `0.223.x`.

## Access log, request log and HTTP span names write the route template, not the raw URL

A request path can carry a credential in a segment (`/api/invites/<token>`) or in the query string (`?token=…`). The api-mode access
log, `LoggerInterceptor` and the SERVER span `otelTraceMiddleware` creates used to copy the raw URL, and every log line written inside
the request carried that span name as `spanName`. They now write the route Express matched (`requestRouteForLog` in
`@app/nest/interceptors/log-redaction`); when no route matched, the path without its query string. A catch-all route (Nest's
`*path` handler for unknown paths under the global prefix) counts as no match.

- **Access log (morgan):** the request line is `":method :route HTTP/…"` instead of `":method :url HTTP/…"`, so
  `GET /api/invites/:token` instead of `GET /api/invites/5f0c…?token=…`. The rest of the line is unchanged. The format and the `xff`
  token moved to `createAccessLogMiddleware` in `@app/nest/boot/access-log`.
- **`LoggerInterceptor`:** `path` is the route template, `query` is replaced by `queryKeys` (parameter names only) and `params` is gone
  (its names are in the template). The `-> … call...` debug line writes the template too.
- **Span name:** the span `otelTraceMiddleware` creates starts as the method alone (`POST`) and is renamed to `{method} {route}` when
  `LoggerInterceptor` runs and again when the response finishes, which also sets `http.route` for a matched route. Log lines written
  before the interceptor (middleware, guards) carry `spanName=POST`. A span someone else created (Sentry, `HttpInstrumentation`) is not
  renamed. Dashboards or queries that filter on a raw path in the access log or in `spanName` need the template instead.
- **`AnyExceptionFilter`:** the warning for a path no route matches (Nest throws `Cannot GET <url>`, query string included) is
  logged as `Cannot GET <path without the query string>`. The response body keeps Nest's message, and a 404 thrown by application code
  keeps its own text.

## Sentry: events carry structure only

`instrument.ts` now initialises Sentry with `sentryStructureOptions()` (`sentry-structure.ts`). Nothing a caller can set turns it off.

- **Kept:** exception class names along the `cause` chain, an error code that passed a shape check (`Oops` combined code, or a plain
  error's `code`), stack frames without variables or source lines, the user `id`, trace ids, short tag values, the runtime contexts, and
  breadcrumb type / category / level.
- **Dropped:** exception values, messages and `logentry`, `request`, `extra`, free-text contexts (for example `llm.providerError`), keys the SDK does not fill inside the kept contexts (`runtime`, `os`, `device`, `app`, `culture`, `cloud_resource`, `trace` keep a fixed list of keys and primitive values), user
  fields other than `id`, the transaction name, the fingerprint, and every console breadcrumb. The event is rebuilt from an allowlist, so
  a field the SDK adds later is dropped until it is added to the list. `sendDefaultPii` is `false`.
- **What can break:** anything that reads exception messages in Sentry (alerts, issue rules, saved searches on message text) sees the
  class name and `error_code` instead. Group and search by those.
- **Tracing and logs stay off.** `tracesSampleRate`, `tracesSampler` and `enableLogs` are not set. `beforeSendTransaction` and
  `beforeSendLog` drop everything, and `traceLifecycle` is `'static'`: with `@sentry/bun` 11.10 the default (`'stream'`) ignores
  `beforeSendTransaction` and sends spans carrying the segment name and the user's email, name and IP address.
- Noise events (`MISSING_ENV_FILE`, deprecation warnings, ...) are still dropped; they are matched before any text is removed.

## OpenRouter: every request carries `provider.data_collection: 'deny'`

Every request this library sends to OpenRouter now has `provider.data_collection` set to `'deny'`, which keeps the request away from
providers that may train on it. It is written once, at the lowest layer: `ApiFetcher.fetch` (and so `getOpenRouter()`) and the `fetch` that
`createOpenRouterClient` gives the AI SDK provider (a `customFetch` is wrapped too). A value the caller wrote, from `providerOptions`,
the model settings or `extraBody`, is overwritten; other `provider` keys such as `order` are kept.

- **What can break:** a model that has no provider satisfying the policy is rejected by OpenRouter. Check each model you use before you
  upgrade. A caller that wrote `data_collection: 'allow'` no longer gets it.
- **There is no switch.** An application that needs another data policy does not use this layer and writes its own client.
- **New exports** for code that cannot go through the AI SDK provider: `openRouterFetch(path, init)` (`@app/utils/fetch`) sends to the
  OpenRouter API through `ApiFetcher.fetch` (the API address is not exported), and `applyOpenRouterDeny(body)` (`@app/utils/openrouter-deny`)
  applies the policy to a body object, for a caller that streams its own body.
- **Not rewritten:** a body that is not a JSON-object string (a stream, `FormData`, bytes) and a `Request` object passed as the first
  argument are sent as they are. `LLMBatch.create` writes the field into the body of every request in the batch (the envelope gets it too, from `ApiFetcher.fetch`).
- **Batch envelope:** a request to `/batches` also carries the top-level `provider` field. This has not been checked against the real batch API; before the first use of `LLMBatch` in an application, submit one real batch and confirm it is accepted.

## Api-mode security response headers: the default policy is tightened

In `api` mode `bootstrap` now sends, by default, the header set meant for API responses:

- `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` (no other directives)
- `Referrer-Policy: no-referrer`
- `X-Frame-Options: DENY`

The other helmet 8 defaults (HSTS, `X-Content-Type-Options`, ...) are unchanged. The values follow the "Security Headers" section of the
OWASP REST Security Cheat Sheet. `grpc` and `scheduler` modes still mount no helmet. The headers are mounted before CORS, so the answer
to an allowed origin's preflight carries them too.

- **What can break:** a page the process serves that has to run script, load external resources or be framed by the same origin, for
  example a GraphQL playground or Swagger UI: the new policy allows none of that. JSON responses are not affected. A controller that
  sets its own `Content-Security-Policy` or `Referrer-Policy` with `res.setHeader` still overrides these headers.
- **Relax one path:** `securityHeaders.routes` takes `{ prefix, helmet }` entries. A request whose path equals the prefix or starts with
  the prefix plus `/` uses that entry's helmet options (`/docs` matches `/docs` and `/docs/x`, not `/docsx`; the query string is ignored).
  The first matching entry wins; a path that matches none uses the default. A prefix must start with `/`, must not end with `/`, must not
  be `/` itself (use `defaults` to change every route) and must not appear twice; otherwise start-up fails with `Oops.Panic.Config`.

  ```ts
  bootstrap(AppModule, onInit, {
    validation: 'standard-schema',
    securityHeaders: {
      routes: [
        {
          prefix: '/docs',
          helmet: {
            contentSecurityPolicy: {
              useDefaults: false,
              directives: {
                'default-src': ["'self'"],
                'script-src': ["'self'"],
                'style-src': ["'self'", "'unsafe-inline'"],
                'img-src': ["'self'", 'data:'],
                'frame-ancestors': ["'none'"],
              },
            },
            referrerPolicy: { policy: 'no-referrer' },
          },
        },
      ],
    },
  });
  ```

- **Replace the default as a whole:** `securityHeaders.defaults` replaces `API_SECURITY_HEADERS` for every route that is not in `routes`.
  Nothing is merged: a route entry or `defaults` goes to helmet as given, so whatever it leaves out takes helmet's own default (helmet adds
  its built-in CSP directives unless `contentSecurityPolicy.useDefaults` is `false`). To change one value of the default, spread it:
  `defaults: { ...API_SECURITY_HEADERS, referrerPolicy: { policy: 'same-origin' } }`.
- **Restore the previous behavior:** pass the previous helmet options to `defaults`, unchanged:

  ```ts
  bootstrap(AppModule, onInit, {
    validation: 'standard-schema',
    securityHeaders: {
      defaults: {
        contentSecurityPolicy: {
          directives: {
            'default-src': ["'self'"],
            'base-uri': ["'self'"],
            'block-all-mixed-content': [],
            'font-src': ["'self'", 'https:', 'data:'],
            'frame-ancestors': ["'self'"],
            'img-src': ["'self'", 'data:', '*'],
            'object-src': ["'none'"],
            'script-src': ["'self'", "'unsafe-inline'", '*'],
            'script-src-attr': ["'none'"],
            'style-src': ["'self'", 'https:', "'unsafe-inline'"],
            'upgrade-insecure-requests': [],
          },
        },
        referrerPolicy: { policy: 'unsafe-url' },
      },
    },
  });
  ```

- **New exports** from `@app/nest/boot`: `API_SECURITY_HEADERS`, `SecurityHeadersOptions`, `SecurityHeadersRoute` and
  `applySecurityHeaders(app, options?)` (what `bootstrap` calls in `api` mode, before `enableCors`; an app that builds its own Nest
  application can call it the same way).

## Telemetry and request-log content capture is opt-in

Model-call telemetry and the request-entry log used to record prompts, completions and request payloads unless told not to.
They now record sizes, timings and identifiers only; content is written when the application asks for it.

- **Model-call telemetry:** `DEFAULT_LLM_TELEMETRY` is `recordInputs: false, recordOutputs: false`. Every model call also passes
  through `withProvenanceTelemetry`, which now fills each item the caller left out from that default. A partial object such as
  `{ isEnabled: true }` therefore no longer records content (the AI SDK treats an omitted item as "record"). To keep content in
  spans, set `recordInputs: true` / `recordOutputs: true` explicitly on the call or in `ai.telemetry`.
- **`LoggerInterceptor`:** the entry log of an HTTP body or an RPC payload writes `{ topLevelKeys, payloadLength }` instead of the
  normalized payload. Key names are not written. To log (masked) values again, construct it with
  `new LoggerInterceptor({ logPayloadValues: true })`, or set the deployment setting `LOG_REQUEST_PAYLOADS=true` (typed
  `SysEnv.LOG_REQUEST_PAYLOADS`, default `false`, deliberately not a database field); the option wins over the setting.
- **Gemini embeddings:** the API key is sent in the `x-goog-api-key` header instead of a `?key=` query parameter. The `#fetch`
  debug log writes only origin and path (`urlForLog`), never the query string or fragment.
- **Span errors:** a span's exception event, status message and `langfuse.observation.status_message` carry
  `describeError(error)` (class name, a code that passed a shape check, and `cause` class names) instead of `error.message` and
  the stack. `describeError` / `describeErrorParts` are in `@app/utils/describe-error`.
  - `LangfuseContract.error` accepts `unknown`; `LangfuseContract.recordException(span, error)` is new.
  - **Breaking:** `LangfuseContract.warning` is removed (it wrote arbitrary text to the status message and had no callers).
  - The `@Trace` decorator's status message follows the same rule.
- Credential-like payload keys are masked by class, not by an exact list: after dropping `-` / `_` and lowercasing, a key ending in
  `token`, `secret`, `password`, `passcode`, `apikey`, `authorization` or `cookie` masks its whole value, whatever its type
  (`fetchToken`, `client_secret`, `{ token: ['x'] }`). `maxTokens`, `inputTokens` and `tokenCount` are unchanged.
- The gRPC service token is compared in constant time; a length mismatch is rejected before the byte comparison, with the same
  `Invalid service token` response.

## `Oops.Panic.AIObjectGenerationFailed` no longer puts model output in the message

When structured output failed, the error message carried the model's partial output (or the validation values, or parser text).
The message is `Error.message`, so every failure had a different message and the model's text reached logs and error trackers.

- **Breaking**: the signature is `AIObjectGenerationFailed(model, finishReason, options?: { cause?: unknown })`. The former third
  argument `partialText` is gone; passing text there is a type error.
- **Breaking**: `finishReason` is the closed type `AIObjectFailureReason` (the AI SDK `FinishReason` plus `unknown`,
  `no-tool-call`, `validation-failed`, `json-parse-failed`). It is part of both the error message and the user message,
  so it cannot be free text.
- `internalDetails` is always `AI object generation failed [<model>] reason=<finishReason>`, so the same model and reason produce
  the same message.
- The detail moves to where it belongs: `NoObjectGeneratedError` stays the `cause` (its `text` is still there for debugging);
  `validation-failed` keeps the Zod error as `cause` and logs the issue summary as `[LLM:validation-failed] … issues=`;
  `parseJsonLoose` attaches the parser attempts as an `AggregateError` cause.

## `Anchored` instant JSON carries its zone once

An `instant`'s JSON used to write the zone twice: the `[Zone]` suffix of `value` and the `zone` field. The two could disagree, so a decoded
object could belong to two zones. The instant's `value` is now only the absolute moment, and `zone` is the only place that says whose time it is.

- **`toJSON()` (instant):** `value` is the UTC instant text (`2026-09-21T10:00:00Z`), no `[Zone]`, no offset; `zone` is unchanged. `date` / `time` are unchanged.
- **`fromJSON()` (instant):** `zone` is required (`assertZone`); `value` must be a UTC instant ending in `Z` (fractional seconds allowed, so `Date#toISOString()`
  output passes). A numeric offset or a `[Zone]` annotation is rejected: `Anchored: instant value must be an absolute UTC moment; ownership lives in zone`.
  A `Z` is notation, not ownership.
- **Breaking for stored / wire instants** in the old form (`…+09:00[Asia/Tokyo]`): they no longer decode. Re-encode them with `toJSON()` before reading them
  with this version. Within this repository's consumers there were no producers or stored rows at the time of the change.
- **`date` / `time` values are checked the same way in `fromJSON`:** a date must be exactly `YYYY-MM-DD`, a time plain clock text (`HH:mm[:ss[.fff]]`); a date with a time and offset, or a time with an offset or a `[Zone]`, is rejected (they used to be accepted with the suffix silently dropped). `fromStored` is unchanged.
- `toString()` is unchanged (RFC 9557, for logs and people).

## `readLocalTime` / `readLocalSpan` require `ownZone`; `@app/utils/utc-offset` added

`ownZone` used to be optional and, when omitted, silently meant "the reader's own zone". A call site
that forgot to pass a value's real attribution therefore rendered someone else's time as `sameZone: true`
with no error. The attribution is now stated at every call site, and two small helpers for text that
carries a UTC offset replace the per-consumer regular expressions.

### What changed

- **Breaking**: `readLocalTime(value, observer, ownZone, sensitivity?)` and
  `readLocalSpan(start, end, observer, ownZone)` — `ownZone` is a required `Zone`. A value that belongs to
  the reader (the Now line, the reader's own span) passes `observer` as `ownZone`; someone else's value
  passes its own attribution zone. Rendered text is unchanged for every call that already passed `ownZone`.
- `formatLocalDateTime` is unchanged for callers: it passes its validated zone as both observer and
  attribution.
- **New**: `@app/utils/utc-offset`.
  - `parseUtcOffsetMinutes(text)` — minutes east of UTC for a spelled offset (`UTC+8`, `GMT-05:30`, `+08:00`,
    `UTC+0530`); `null` for anything else. Hours 0–14, minutes 0–59.
  - `isFixedOffsetZone(zone)` — true for the zone names whose offset never changes: `UTC`, `GMT`, `Etc/UTC`,
    `Etc/GMT`, `Etc/GMT±N`.
  - These answer different questions and do not overlap (`Etc/GMT+8` is a zone name, `UTC+8` a spelled
    offset). Neither makes an offset acceptable as an attribution zone: `assertZone` still rejects offsets.

### Migrating

- Calls that omitted `ownZone`: add the argument — `readLocalTime(v, observer, observer)` for the reader's
  own value, the value's attribution zone otherwise. `tsc` lists every call site.
- Consumers that keep their own `UTC±N` / `Etc/GMT±N` regular expression may switch to the helpers above.

## Decouple class-validator / class-transformer in favor of NestJS 12 Standard Schema & GraphQL SDL

`@danielwii/libs-cli` has completely decoupled from `class-validator` and `class-transformer` as core dependencies,
migrating to NestJS 12 first-class `@standard-schema/spec` (Zod, Valibot, ArkType) and native GraphQL SDL boundaries.

### What changed

- **Environment configuration (`@app/env`)**:
  - **Clean Cut & Zero Shims**: Completely eradicated legacy validation decorator shims (`@IsString`, `@IsNumber`, `@IsBoolean`, `@IsOptional`, `@IsEnum`, `@Min`, `@Type`, `plainToInstance`, `validateSync`). The library no longer maintains reflection-based shims.
  - `@Transform()` and legacy transform functions (`booleanTransformFn`, `objectTransformFn`, `arrayTransformFn`) are completely eradicated.
  - Configuration parsing and coercion are now strictly Schema-First / Contract-First via `baseEnvSchema` (Fail-Fast at bootstrap) and `createEnvConfig` with Zod / Standard Schema.
  - **Dynamic Database Fields (`asDatabaseField`)**:
    - Introduced `asDatabaseField` for colocated, self-documenting database-managed field declarations directly on Zod schemas.
    - Database sync validation (`syncFromDB`) now enforces **Single Source of Truth via Schema**: overrides from `sys_app_settings` are strictly parsed and coerced via the field's schema node (e.g. `min(30_000)` constraints). Invalid values are safely rejected (Safe-Reject) without corrupting memory or crashing runtime.
    - Legacy `@DatabaseField` class decorator remains backward-compatible.
- **GraphQL Code-First (`@app/utils/graphql`)**:
  - `@Allow()` decorators are removed from `CursoredRequestInput`. In GraphQL Code-First, the GraphQL SDL engine (`@Field()`) natively enforces input types and rejects unknown input fields with a validation error (graphql-js `coerceInputValue` for variables, `ValuesOfCorrectTypeRule` for literals); it does not strip them. The default `class-validator` pipe is a separate boundary and still applies — see "Pagination inputs" under Required consumer changes.
  - `export function Allow()` is marked `@deprecated` and remains as a no-op only for migration compatibility.
  - Added exportable `cursoredRequestSchema` (Zod) for consumers validating pagination with NestJS 12 Standard Schema. It is only exported: `CursoredRequestInput` does not carry a static `schema`, and a pipe only picks up a `schema` that the input class itself owns (`Object.prototype.hasOwnProperty`, `resolveOwnedStandardSchema` in `nest/src/boot/bootstrap.ts`), so a subclass never inherits a parent's schema. Reference it explicitly (`@Args('input', { schema: cursoredRequestSchema })`) or declare it as the subclass's own `static readonly schema`.
- **Bootstrap Validation Pipes (`@app/nest/boot`)**:
  - `bootstrap()` now registers `AppStandardSchemaValidationPipe` (extending NestJS 12 `StandardSchemaValidationPipe`) to natively validate Standard Schemas from parameter metadata (`@Body({ schema })`, `@Args({ schema })`) and static class schemas (`metatype.schema`).
  - Added `DualBoundaryValidationPipe` which automatically bypasses `class-validator` `whitelist: true` filtering when a Standard Schema is present, eliminating the legacy conflict where non-class-validator inputs were stripped to empty objects.
  - **Breaking: `BootstrapOptions.validation` is required.** `'standard-schema'` mounts only `AppStandardSchemaValidationPipe` and constructs neither `DualBoundaryValidationPipe` nor `GraphqlAwareClassSerializerInterceptor`. `'legacy'` keeps the previous default (both legacy pieces mounted, `whitelist: true`) and is deprecated; it will be deleted together with the two legacy pieces once the last consumer has moved to `'standard-schema'`. Omitting `validation` is a compile error, not a silent fall back to `'legacy'`.
  - **Breaking: `BootstrapOptions.validationPipe` is removed** (it was `boolean | ValidationPipeOptions`); `validation` replaces it. Object-form `ValidationPipeOptions` are no longer accepted: `'legacy'` always uses `GLOBAL_VALIDATION_PIPE_OPTIONS` (`enableDebugMessages`, `transform`, `whitelist`).
  - **Breaking: `bootstrap(AppModule, onInit, options)`** — `options` is now a required argument, so `onInit` is typed `((app) => Promise<void>) | undefined` (pass `undefined` when there is none).
  - **Breaking: boundary helpers take the mode.** `createGlobalValidationPipes(mode, standardSchemaValidationPipeOption?)`, `configureGrpcMicroserviceBoundary(target, reflector, provider, mode, standardSchemaValidationPipeOption?)` and `connectGrpcMicroserviceWithBoundary(app, microserviceOptions, bootMode, provider, validation, standardSchemaValidationPipeOption?)` replace the former `validationPipeOption` parameter with the same `'standard-schema' | 'legacy'` value. `bootstrap()` now also passes `options.standardSchemaValidationPipe` to the gRPC boundary, so a custom `exceptionFactory` applies to the microservice's global pipes as well as the app's (previously the microservice pipes always used the defaults). `createGlobalValidationPipe()` (singular) takes no argument, returns the legacy pipe and is deprecated.
  - `standardSchemaValidationPipe` (the `exceptionFactory` option) is unchanged.

### Required consumer changes

- **Environment variables**:
  - Do not use `@Transform()` or legacy `@Is*` / `@Type` decorators on environment classes. Subclasses of `AbstractEnvironmentVariables` no longer require reflection decorators.
  - Core system environments are validated at bootstrap via `baseEnvSchema` (Fail-Fast). For modular or custom service configurations, pass Zod schemas directly to `createEnvConfig(schema)`.
  - **Decouple `DEFAULT_LLM_MODEL` from SysEnv**: `DEFAULT_LLM_MODEL` is no longer a system-level environment variable on `AbstractEnvironmentVariables` / `SysEnv`. Downstream applications requiring a default LLM model should declare it directly in their own application environment class (e.g. `class AppEnvironmentVariables extends AbstractEnvironmentVariables { @LLMModelField() DEFAULT_LLM_MODEL?: string; }`). This prevents non-AI API services from being blocked by mandatory AI provider key validations during bootstrap.
- **GraphQL Code-First DTOs (`@app/nest/contract` — 100% Zod v4 AST Auto-Derivation)**:
  - Instead of maintaining duplicate `@Field()` decorators or manual field tables alongside Zod schemas, use `createSchemaInputType(schema, 'MyInput', options?)` and `createSchemaArgsType(schema)` from `@app/nest/contract` (or `@app/nest/contract/schema-gql`).
  - Both factories inspect the Zod v4 AST (`schema.shape` and `_zod.def`) and derive field definitions immediately in the factory; metadata is registered on the concrete subclass when decorated with `@SchemaGqlType()` (for example `@SchemaGqlType() class MyInput extends createSchemaInputType(MySchema, 'MyInput') {}`).
  - **Zod v4 $\to$ GraphQL SDL Derivation Mapping Table**:

    | Zod v4 Schema Expression                                                                            | Derived GraphQL SDL Type                        | Notes                                                                                                                                                                                               |
    | --------------------------------------------------------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | `z.string()`, `z.cuid()`, `z.ulid()`, `z.nanoid()`                                                  | `String!`                                       | Non-UUID strings default to `String`                                                                                                                                                                |
    | `z.uuid()`, `z.guid()`, `z.string().uuid()`                                                         | `ID!`                                           | Automatic `ID` scalar derivation for UUID/GUID                                                                                                                                                      |
    | `z.string().meta({ gqlType: 'ID' })` (or `{ gqlId: true }`)                                         | `ID!`                                           | Explicit `ID` override for non-UUID identifier strings                                                                                                                                              |
    | `z.number()`                                                                                        | `Float!`                                        | Standard numbers default to `Float`                                                                                                                                                                 |
    | `z.int()`, `z.number().int()`                                                                       | `Int!`                                          | Integer checks (`safeint` / `int32` / `isInt`) derive `Int`                                                                                                                                         |
    | `z.boolean()`                                                                                       | `Boolean!`                                      | Boolean scalar                                                                                                                                                                                      |
    | `z.date()`                                                                                          | `DateTime!`                                     | Mapped to `@nestjs/graphql` `Date` scalar                                                                                                                                                           |
    | `z.enum(MyEnum)` / `z.nativeEnum(MyEnum)`                                                           | `MyEnum!`                                       | Enum must be registered via `registerEnumType(MyEnum, { name })`                                                                                                                                    |
    | `NestedInputSchema` (registered via `createSchemaInputType`)                                        | `NestedInput!`                                  | Looked up automatically from the WeakMap registry populated when `@SchemaGqlType()` decorates the nested subclass (without leaking the nested `InputType`'s class-level description onto the parent field)                                  |
    | `z.array(T)`                                                                                        | `[T!]!`                                         | Non-null list of non-null items (`nullable: false`)                                                                                                                                                 |
    | `z.array(T).optional()` / `.nullable()` / `.nullish()`                                              | `[T!]`                                          | Nullable list of non-null items (`nullable: true`)                                                                                                                                                  |
    | `z.array(T.nullable())`                                                                             | `[T]!`                                          | Non-null list of nullable items (`nullable: 'items'`)                                                                                                                                               |
    | `z.array(T.nullable()).optional()` / `.nullable()`                                                  | `[T]`                                           | Nullable list of nullable items (`nullable: 'itemsAndList'`)                                                                                                                                        |
    | `T.optional()`, `T.nullable()`, `T.nullish()`                                                       | `T` (nullable)                                  | All three map to `nullable: true` in GraphQL SDL (`T` without `!`)                                                                                                                                  |
    | `T.default(val)`                                                                                    | `T! = val`                                      | Passes `defaultValue: val` to `@Field({ defaultValue: val, nullable: false })`, matching `@Args(..., { defaultValue: val })` byte-for-byte                                                          |
    | `T.optional().default(val)` / `T.nullable().default(val)`                                           | `T = val`                                       | Passes `defaultValue: val` with `nullable: true`                                                                                                                                                    |
    | `T.prefault(val)`                                                                                   | `T` (nullable in SDL)                           | Marks SDL field as `nullable: true` without printing `= val` in SDL while Zod supplies `val` pre-parse at runtime                                                                                   |
    | `T.describe('text')` / `T.meta({ description: 'text' })`                                            | `"""text"""`                                    | Emitted as GraphQL SDL field description (on fields) or `@InputType` class description (when placed on the root object schema or passed via `createSchemaInputType(schema, name, { description })`) |
    | `T.meta({ deprecationReason: 'reason' })` (or `{ deprecated: true, deprecationReason?: 'reason' }`) | `@deprecated(reason: "reason")` / `@deprecated` | Emitted on both `@InputType` fields and `@ArgsType` arguments (including `@SchemaGqlType()` concrete subclasses)                                                                                                       |
    | `T.meta({ gqlName: 'external_name' })`                                                              | `external_name: T`                              | Overrides the GraphQL SDL field/argument name (`@Field({ name })`)                                                                                                                                  |
    | `RootSchema.meta({ isOneOf: true })` / `createSchemaInputType(S, name, { isOneOf: true })`          | `input X @oneOf`                                | Forwards `isOneOf: true` to `@InputType`                                                                                                                                                            |

- **Inbound Contract Coverage & Staged Default-Deny (`@app/nest/testing` & `@app/nest/boot`)**:
  - **Static Coverage Gate (`collectInboundContractCoverage`)**: Scans the NestJS module tree (including `DynamicModule`, `forwardRef`, controller/resolver inheritance chains, `@Body({ schema })`, `@UsePipes()`, and multi-`@Payload()` gRPC handlers) at zero boot cost with zero escape hatches (`@RawInput` is removed). Framework transport contexts (`@Req`, `@Res`, `@Headers`, `@Ctx`, etc.) are automatically excluded from the business input denominator.
  - **Staged Runtime Default-Deny (`missingSchema?: 'allow' | 'reject'`)**: `BootstrapOptions.standardSchemaValidationPipe` accepts `{ missingSchema?: 'allow' | 'reject', exceptionFactory?: ... }`. It defaults to `'allow'` during the Expand $\to$ Contract migration phase so services that already set `validation: 'standard-schema'` can upgrade `@danielwii/nestjs-libs` immediately without breaking un-migrated endpoints, then flip `missingSchema: 'reject'` once `collectInboundContractCoverage` reports `uncovered === 0`.
- **Pagination inputs (silent data loss with the legacy pipe)**:
  - Symptom: with `validation: 'legacy'`, a request that reaches `CursoredRequestInput`, or any subclass of it, arrives as `{}`: `first` and `after` are removed, so even the default `first = 20` is gone, and no error is raised. Business fields added by a subclass without `class-validator` decorators are removed as well.
  - Cause: the `'legacy'` pipe is `DualBoundaryValidationPipe` with `whitelist: true` (`nest/src/boot/bootstrap.ts`, `GLOBAL_VALIDATION_PIPE_OPTIONS` and `createGlobalValidationPipes`). It strips every property that has no `class-validator` decorator, and `CursoredRequestInput` has none. It skips whitelisting only when a Standard Schema is found through `resolveOwnedStandardSchema`, which accepts the argument-level `schema` or a `static schema` the class owns itself.
  - Fix, any one of:
    1. Give the input class its own `static readonly schema` (for example `cursoredRequestSchema.extend({ ... })`). It must be declared on every class that is used as an argument type; a child class of a class that owns a schema does not inherit it.
    2. Re-declare the fields on the subclass with `class-validator` decorators (`@IsOptional() @IsInt() first`, `@IsOptional() @IsString() after`, plus the subclass's own fields).
    3. Use `validation: 'standard-schema'`: no whitelist pipe is mounted, so the fields reach the resolver unchanged. This is the only mode in which the silent deletion cannot happen.
  - For an argument typed directly as `CursoredRequestInput`, pass the schema on the argument: `@Args('input', { schema: cursoredRequestSchema })`.
- **Environment subclasses of `AbstractEnvironmentVariables`** (`env/src/configure.ts`, `AppConfigure.validate`):
  - Coercion follows the type of the class default value: a `number` default parses the variable as a number, a `boolean` default as a boolean, anything else stays a string. A non-string field declared without a default (`PORT_LIMIT?: number`) therefore receives the raw string — always give non-string fields a default.
  - An invalid number or boolean in the environment throws at startup (`Invalid numeric environment variable`, `Invalid boolean environment variable`). Booleans accept `true/1/yes/on` and `false/0/no/off`, case-insensitively.
  - An empty-string variable is ignored and the class default is kept (a default-`true` flag stays `true`).
  - A field whose default is an array or object keeps the raw string when it is supplied through the environment; it is not parsed. A database override with `@DatabaseField('json')` is parsed (`syncFromDB`, JSON5).
  - A required field declared as `declare X: string` has no startup check any more: when the variable is missing the process starts with `undefined`, so consumers must assert required values themselves at startup.
  - `@Is*` and `@Transform` decorators on environment classes are not read and have no effect.
- **Startup dependencies**:
  - `validation: 'standard-schema'`: neither `class-validator` nor `class-transformer` is needed to start. The libs code has no top-level import of either package, and in this mode `bootstrap()` constructs neither `DualBoundaryValidationPipe` nor `GraphqlAwareClassSerializerInterceptor`.
  - `validation: 'legacy'`: both packages must be installed. Nest's `ValidationPipe` constructor (which `DualBoundaryValidationPipe` extends) loads `class-validator` and `class-transformer`, and `ClassSerializerInterceptor` (which `GraphqlAwareClassSerializerInterceptor` extends) loads `class-transformer` when constructed; a missing package makes the process exit at startup. This applies to the gRPC boundary setup and the main app setup alike (`nest/src/boot/bootstrap.ts`).
- **Environment checks at startup**:
  - With `NODE_ENV=production`, `bootstrap()` throws unless `ENV` or `DOPPLER_ENVIRONMENT` is set (`nest/src/boot/bootstrap.ts`, the production check before the startup banner); the former fallback to `dev` is gone. The check lives in `bootstrap()`, not in `AppConfigure`.
  - `baseEnvSchema` validates enumerated values for every service, including with `NODE_ENV=test`: `ENV` in `prd|stg|dev`, `NODE_ENV` in `development|production|test`, `LOG_LEVEL` in `verbose|debug|log|warn|error|fatal`. Any other value throws at startup (`env/src/configure.ts`, `baseEnvSchema`).
  - Database overrides of base-class numeric fields must satisfy the schema node, for example `AI_LLM_TIMEOUT_MS` must be at least 30000; a value below the range is rejected and the previous value is kept (`syncFromDB`, `skip invalid DB value`).
- **Full modernization**:
  - Choose `validation: 'standard-schema'`, then remove `class-validator` and `class-transformer` from the application dependencies. Nothing else in the libs startup path needs them (see Startup dependencies).
  - Consumers that still have `class-validator` DTOs, or `@Exclude` / `@Expose` serialization, should choose `validation: 'legacy'` for now and switch to `'standard-schema'` after migrating those DTOs and serialization rules. Under `'standard-schema'` the `class-validator` decorators are not evaluated and `@Exclude` / `@Expose` are not applied.

### How migration is proven

- `bun run typecheck`, `bun run lint`, and `bun test` (974 pass / 0 fail across 75 test files) pass cleanly.
- `CursoredRequestInput` static schema integration verified via unit tests in `graphql.spec.ts`.
- gRPC microservice boundary enhancer tests in `bootstrap.spec.ts` pass without regression.
- Validation mode: `bootstrap.spec.ts` asserts the pipe and interceptor lists per mode (`standard-schema` mounts only the Standard Schema pipe; `legacy` keeps the previous default), that `standard-schema` never reaches Nest's `loadValidator` / `loadTransformer`, the pagination whitelist behaviour per mode, and, with `@ts-expect-error`, that omitting `validation` does not compile.

## `Zone` is a branded type, never floating; `assertZone` is its only constructor; floating time is a separate constructor

Breaking at compile time. `Zone` was `export type Zone = string` — any string satisfied it,
so "did anyone actually validate this zone" was a convention enforced only by code review, not
by `tsc`. It is now `string & { readonly [zoneBrand]: unique symbol }`: a bare string literal, a
`string`-typed variable, or a value returned by anything other than `assertZone` no longer
satisfies `Zone`. This closes the exact gap that let an unchecked, un-normalized zone string
reach a stored-attribution write boundary or a rendered observer zone by accident — the brand
makes "forgot to validate" a `tsc` error instead of a runtime data-correctness bug found later.

`Zone` also no longer has a floating variant. Floating ("跟着人走" / RFC 5545's "floating" —
a recurring clock time with no fixed zone, e.g. a daily 7am reminder that's 7am wherever the
person currently is) was previously a special string value (`FLOATING`) that a `Zone` could
equal, gated by a `shape` parameter at the one call site (`Anchored.time`) that accepted it.
That modeled floating as a degenerate zone, when it's actually a wholly different kind of
anchoring that only the `time` shape has: a real timezone _is_ an attribution; floating
_defers_ attribution to whoever eventually reads the value. Squeezing it into the `Zone` slot
meant every `Zone` consumer had to know, or forget, that one specific shape's zone value might
not be a zone at all.

### What changed

- `Zone`'s only constructor is `assertZone(zone: string): Zone`. It no longer takes a `shape`
  parameter and unconditionally rejects the string `'floating'` — there is no shape for which
  it's an acceptable `Zone` value anymore.
- `assertViewerZone` is now a **deprecated alias** for `assertZone` (identical rules now that
  `Zone` never allows floating, so there's nothing left for a separate observer-side validator
  to do). It will be removed in a future version; call sites should migrate to `assertZone`.
- Floating time is a **separate constructor**, not a `Zone` value: `Anchored.floatingTime(time)`
  (no zone parameter — there is no zone to pass). `Anchored.time(time, zone: Zone)` now only
  ever anchors to a real, non-floating zone. Internally, `time`'s anchoring is a discriminated
  union (`{kind: 'zone', zone: Zone} | {kind: 'floating'}`); `instant`/`date` don't have this
  union at all, since they only ever anchor to a real `Zone`.
- `Anchored.instant`/`Anchored.date`/`Anchored.time`/`.in()` accept **only** `Zone` and no
  longer re-validate internally — the brand is the proof that validation already happened once,
  at construction. Calling any of them with a bare string is a compile error, not a runtime 400.
- `AnchoredJson.zone` is now `Zone | 'floating'` — the storage/wire boundary is the _only_ place
  the literal `'floating'` still appears (`toJSON()` emits it for a floating `time`; `fromStored`/
  `fromJSON` recognize it only for `shape === 'time'` and route to `floatingTime`; any other
  shape carrying `'floating'` is rejected the same as any other invalid zone string, by
  `assertZone`). The exported `FLOATING` constant is **removed** — there is no longer a typed
  value business code should reference; a piece of code that means "floating" should call
  `Anchored.floatingTime`, not compare a zone to a sentinel.
- `Anchored.fromStored`/`Anchored.fromJSON` are unchanged in spirit and stay the genuine
  untrusted-boundary entry points: their `zone` parameter is still `string | null | undefined`
  (persistence/JSON carries no brand), and they still call `assertZone` internally before
  constructing.
- `readLocalTime`/`readLocalSpan` (`@app/utils/prompt`) take `Zone` for `observer`/`ownZone`
  and no longer validate internally, for the same reason. `formatLocalDateTime`/`zonedAt` are
  unchanged in signature (`timezone?: string | null`) — they remain the boundary functions that
  call `assertZone` before ever constructing an `Anchored` or calling `readLocalTime`. Neither
  of these ever accepted floating (they're `instant`-shape only), so nothing changes for them
  beyond `assertZone`'s narrower signature.

### Required consumer changes

A consumer that already resolves its own zone value through some validating step before handing
it to `Anchored.*`/`readLocalTime`/`readLocalSpan` — i.e. it passes a variable, not a literal —
needs no source change; `tsc` will simply confirm (or refute) that the value flowing in actually
came from `assertZone` at some point upstream. A call site passing a bare string literal, or a
`string`-typed value it never validated, fails to compile and must first resolve it through
`assertZone`.

A consumer calling `assertZone(x, shape)` with the two-argument form must drop the second
argument — `assertZone` is now single-arity. A consumer calling `Anchored.time(t, someFloatingZone)`
where `someFloatingZone` came from validating the string `'floating'` must switch to
`Anchored.floatingTime(t)` instead; `assertZone('floating')` now throws. As of this PR, no
call site in this repo's own consumers does either — floating and `Anchored.time` had zero
adoption outside this library's own tests, so this ships as a clean model rather than a
transitional one.

### How migration is proven

`bun run typecheck`, `bun run lint`, and `bun test` are clean, including `@ts-expect-error`
compile-time assertions (in this repo's own spec files, which — unlike some consumers'
`tsconfig` — are not excluded from typecheck) proving: a bare string literal no longer satisfies
`Zone` at `Anchored.instant`/`.in()`; and the literal `'floating'` specifically has no type-level
shortcut into a `Zone`-typed parameter either — it's rejected as an ordinary unchecked string,
not because of any floating-specific rule.

### Open naming question

`assertZone` now does double duty as both "the validator" and "the only way to construct a
`Zone`" — a caller reading `assertZone(x)` for the first time may read it as a pure assertion
(throws-or-void) rather than a parse-and-return. `parseZone` would read more accurately as
"parse, don't validate," matching the pattern's usual name. Deferred to a follow-up rename
(if wanted) rather than bundled into this PR, to keep this diff to the brand itself.

## `@app/utils/prompt` time rendering consolidates onto `Anchored`; offsets rejected; 3 zero-consumer exports removed

`@app/utils/prompt` had its own, second implementation of "is this timezone valid" and
"project an instant into it" — the same rules `@app/utils/anchored`'s `Anchored`/`assertZone`
already enforce for stored attribution. This revision removes the duplicate and adds one new
core function that both `formatLocalDateTime` and a new span renderer build on.

### What changed

- **New**: `readLocalTime(value, observer, ownZone?, sensitivity?)` — the one validate +
  project + render implementation for model-facing local time. `value` is an instant or a
  `Temporal.PlainDate`. `observer` (required, no default) is whoever is reading the text.
  `ownZone` (optional) is the value's own attribution zone when it differs from the observer
  (e.g. someone else's event); omitted, it equals `observer` and the result is trivially
  same-zone. Returns `{ text, shape, zone, ownZone, sameZone, ownText?, weekday, dayPeriod? }`
  (`dayPeriod` only for `shape: 'instant'`). `formatLocalDateTime`'s body is now
  `readLocalTime(...).text`.
- **New**: `readLocalSpan(start, end, observer, ownZone?)` — a start–end instant range in the same
  wording (`2026-09-23 15:00–16:00 (Asia/Taipei)`, or `→` across a local day boundary).
  When the two endpoints carry different UTC offsets (a span crossing a DST transition) each clock is printed with its offset, e.g. `01:30-07:00–01:30-08:00`, because identical local clocks can name different instants there. Blank endpoints throw; a blank attribution zone passed to `readLocalTime` throws instead of being treated as omitted.
- **New types**: `TimeReading`, `SpanReading`, `LocalTimeValue` — a _reading_ is a time as one reader sees it: `text` is presentation for the model, never an identity; `instant` / `start` / `end` (ISO-8601 UTC) are for code. Ambiguous local clocks (DST repeated hour) carry their UTC offset in `text`; a cross-midnight owner date rides in `ownText`.
- **Breaking**: a raw UTC offset (`"+8"`, `"+08:00"`) as `timezone`/`observer` — to
  `formatLocalDateTime`, `zonedAt`, `readLocalSpan`, `readLocalTime`, or
  `PromptBuilder.render()`'s (later replaced by `PromptBuilder.compile()`) `timezone` option — now throws instead of being tolerated. Only
  IANA identifiers (and, where the shape allows it, `FLOATING`) are accepted; this is the same
  rule `Anchored` already applied to stored attribution, now applied uniformly to observer
  zones too. A caller with a legacy offset-format zone must resolve it to an IANA identifier
  before calling.
- **Removed** (zero call sites in every downstream consumer checked at removal time):
  `zonedNow`, `formatLocalDate`, `formatLocalShortTime`. `zonedAt` is kept — it has an active
  consumer — as a thin shell over the same projection, same signature and return type
  (`Temporal.ZonedDateTime`).
- `decorateWithNow`'s `<now>` label now shares the same weekday/day-period wording assembly as
  `formatLocalDateTime`'s Now-line text (previously two separate copies of the same
  concatenation); its own output format (time embedded in the tag body, zone as a separate XML
  attribute) is unchanged.
- **Breaking**: an explicit empty string as `readLocalTime`'s/`formatLocalDateTime`'s `value`
  now throws instead of being read as "now" — only omitting the argument (`undefined`) means
  "now". A caller that built an empty string to mean "no value" must omit the argument instead.
- `TimeSensitivity.Hour` (`"01 AM"`) falls back to `Minute` granularity only inside a DST-repeated
  hour, so the disambiguating UTC offset reads as `01:30-07:00` instead of appending after
  `AM`/`PM` (`01 AM-07:00`, which reads as a range). Unambiguous `Hour`-sensitivity renders are
  unchanged.

### Required consumer changes

None for a consumer that only ever passes IANA zone identifiers (the norm since the write
boundary work in this same effort started enforcing that on stored attribution). A consumer
still passing a raw UTC offset as an observer/render timezone must resolve it to an IANA
identifier first. A consumer importing `zonedNow`, `formatLocalDate`, or
`formatLocalShortTime` must migrate to `readLocalTime`/`formatLocalDateTime` — the import
will no longer resolve. A consumer building an empty string to mean "use the current time"
must omit the argument instead.

### How migration is proven

`bun run typecheck`, `bun run lint`, and `bun run test` (828 pass / 0 fail) are clean.
`zonedNow`/`formatLocalDate`/`formatLocalShortTime` had zero references in every downstream
consumer checked at removal time and zero references in this repo's own test suite.

## Removed the 3 deprecated prompt factory functions

`createBasePrompt`, `createPrompt`, and `createEnhancedPrompt` (all in
`@app/utils/prompt`, all marked `@deprecated` in favor of
`PromptBuilder.from(config).render(options)` from `@app/utils/prompt.xml` — later replaced by `PromptBuilder.from(config).compile(options)`)
are removed, along with their private helpers (`PromptSchema`,
`RequirementsSchema`, `SpecialConsiderationsSchema`, `renderList`) that had no
other caller.

### What changed

The three functions, their supporting types/schemas, and the `dedent` import
they alone used are gone from `@app/utils/prompt`. Nothing else in that module
changed — `formatLocalDateTime`, `formatLocalDate`, `formatLocalShortTime`,
`zonedNow`, `zonedAt`, `generateJsonFormat`, `customJsonFormatSupportOutput`,
and the cache-aware prompt decorators (`decorateWithNow`, `decorateUserInput`)
are all untouched.

### Required consumer changes

None for a consumer that has already migrated to `PromptBuilder` — this was
the only supported path since these three were deprecated. A consumer that
still imports `createBasePrompt`, `createPrompt`, or `createEnhancedPrompt`
must move to `PromptBuilder.from(config).compile(options)` (the `.render(options)` method mentioned in the earlier draft of this entry has since been removed; use `statelessInstructions(...)` for plain static prompts) before advancing
past this revision; the import will no longer resolve.

### How migration is proven

Zero call sites in every downstream consumer checked at removal time, and
zero references in this repo's own test suite — the functions had been fully
superseded by `PromptBuilder`, which already carries its own spec coverage in
`prompt.spec.ts`. `bun run typecheck`, `bun run lint`, and `bun run test`
(813 pass / 0 fail) are clean after removal with no other file touched.

## `@app/utils/prompt` time formatting requires an explicit timezone

Breaking at runtime (not a type error). `formatLocalDateTime`, `formatLocalDate`,
`formatLocalShortTime`, `zonedNow`, `zonedAt`, and anything that renders through
`PromptBuilder.render()`'s (later replaced by `PromptBuilder.compile()`) `now`/`timezone` — every one of these previously
fell back to `process.env.TZ`, then the host's own timezone, whenever the
caller omitted (or passed an invalid) `timezone`. That default silently leaked
the process's own timezone into text meant to read as someone else's "now": a
prompt built for a person in one zone, running on a host or local machine in
another, showed the WRONG local time with no error to signal it.

### What changed

A missing or unrecognized `timezone` now throws `TypeError` (message contains
`timezone`) instead of defaulting. There is no fallback value; the caller must
always know and pass the timezone of whoever is meant to read the rendered
time.

### Required consumer changes

Audit every call site that renders a time through this module (`formatLocalDateTime`,
`zonedNow`, `zonedAt`, `formatLocalDate`, `formatLocalShortTime`, `PromptBuilder.render()` (now `PromptBuilder.compile()`)
with `now` not explicitly `null`) and confirm each one passes the timezone of
the actual reader — the requesting member's timezone, falling back to the
family/org's own timezone only when there is no individual to attribute it to.
A call site that has no such value available and only wants to omit the time
entirely should pass `render({ now: null, ... })` (now `compile({ now: null, ... })`, or skip calling these
functions), not invent a placeholder zone.

## `assertZone` exported from `@app/utils/anchored`

Additive. The zone check that `Anchored` already applies at construction is now
also exported as `assertZone(zone, shape)`, so a consumer's write boundary can
validate and canonicalize an attribution zone with the same rule the read side
uses. `shape` (`'instant' | 'date' | 'time'`) is the shape being stored; it
decides whether `FLOATING` is acceptable (only for `'time'`). No consumer change is required; consumers that keep their
own IANA check may replace it with this one.

## Native Temporal and datetime trim

This Libs revision removes the `@js-temporal/polyfill` dependency and seven
unused exports from `utils/src/datetime.ts`, and establishes a runtime floor:
**Bun ≥ 1.4** (native `Temporal`). Consumers pin Libs by an exact Git gitlink;
a consumer that keeps its old pin is unaffected.

### What changed

- `@js-temporal/polyfill` is no longer a dependency. Every Libs file that
  imported `{ Temporal }` from it now uses the global that Bun 1.4 provides.
- Removed from `@app/utils/datetime` (zero references in every locally checked
  consumer at removal time): `normalizeTimezoneWithLog`, `parseTimezoneOffset`,
  `formatDateToYmd`, `parseYmdToUtcDate`, `isValidYmdDate`, `dateToPlainDate`,
  `plainDateToUtcDate`.
- `normalizeTimezone` is kept and now validates non-offset input through
  Temporal: unknown identifiers return `null` instead of passing through, and
  identifiers are case-normalized (`asia/tokyo` → `Asia/Tokyo`).
- New module: `@app/utils/anchored` (`Anchored`, `FLOATING`).

### Required consumer changes

All of these land in the **same change** as the gitlink advance.

#### 1. Regenerate `bun.lock`

Libs is a workspace member, so the consumer's committed `bun.lock` records
`@js-temporal/polyfill` inside the libs workspace block. CI and Docker install
with `--frozen-lockfile` and fail before typecheck runs. After advancing the
gitlink, run `bun install` in the consumer and commit the resulting lockfile.

#### 2. Enable Temporal types in `tsconfig`

The global `Temporal` is typed only by TypeScript's own
`lib.esnext.temporal.d.ts`; `@types/bun` does not declare it. A consumer whose
`lib` omits it fails with `TS2304: Cannot find name 'Temporal'` in the vendored
Libs files.

```jsonc
"lib": ["ES2022", "ESNext.Temporal"] // or ["ESNext"]
```

A consumer whose `tsconfig` extends `libs/tsconfig.base.json` inherits
`lib: ["ESNext"]` and needs no change. A consumer that sets its own `lib`
without `ESNext.Temporal` must add it.

#### 3. Own any `Date ↔ PlainDate` boundary codec

`dateToPlainDate` / `plainDateToUtcDate` have no successor in Libs. A consumer
that needs a Prisma `@db.Date` codec owns it, and keeps the invariant the removed
code carried: read with **UTC** accessors (`getUTCFullYear` / `getUTCMonth` /
`getUTCDate`) and write `Date.UTC(y, m - 1, d)`; otherwise a date column crosses
a day boundary in any non-UTC process.

### How migration is proven

1. the recorded `libs` gitlink advances to this revision;
2. the consumer's `bun.lock` no longer lists `@js-temporal/polyfill`;
3. the consumer's `tsconfig` `lib` resolves `Temporal`;
4. no active reference to any removed export;
5. the consumer's normal typecheck, tests, and lint pass against the advanced
   gitlink **on Bun ≥ 1.4**.

Passing typecheck is not runtime evidence for this revision: `tsc` resolves
`Temporal` from `lib` on any runtime, while only Bun ≥ 1.4 provides the global.
A Temporal-less runtime fails at boot with `ReferenceError: Temporal is not
defined`.

## Oops hard retirement

This Libs revision hard-removes three historical compatibility paths:

- `@app/nest/exceptions/oops-factories`;
- `Oops.NotFound`;
- direct `new Oops.Panic({...})` construction without an explicit `oopsCode`.

Consumers pin Libs by an exact Git gitlink. A consumer that keeps its old pin
keeps the old behavior and is not affected by this revision. A consumer that
advances its gitlink to this revision must complete the migration below in the
same change. There is no cross-version runtime compatibility layer.

### How migration is proven

A consumer is migrated only when all of the following evidence exists in its
upgrade change:

1. the recorded `libs` gitlink advances to the hard-removal revision;
2. the removed import and factory path have zero active references;
3. every direct Panic constructor has a deliberate, non-empty `oopsCode`, or is
   replaced by a shared factory with exactly matching semantics;
4. the consumer's normal typecheck, tests, and lint pass against the advanced
   gitlink.

A consumer still pinned to an older Libs commit is intentionally **not
migrated**. That is safe and observable from the gitlink; it is not evidence
that this revision needs a compatibility alias.

If a consumer advances the gitlink without migrating, expected compiler errors
are the enforcement mechanism: the removed module cannot be resolved,
`Oops.NotFound` does not exist, or `PanicConfig.oopsCode` is required.

### Required source changes

#### 1. Remove side-effect factory imports

Before:

```ts
import { Oops } from '@app/nest/exceptions/oops';

import '@app/nest/exceptions/oops-factories';
```

After:

```ts
import { Oops } from '@app/nest/exceptions/oops';
```

No replacement import is required. Importing `oops.ts` exposes every supported
factory at runtime.

#### 2. Use the canonical not-found factory

Before:

```ts
throw Oops.NotFound('设备', deviceId);
```

After:

```ts
throw Oops.Block.NotFound('设备', deviceId);
```

The observable contract remains `404 / CLIENT_INPUT_ERROR / GN02`, including
the existing user message and internal details.

#### 3. Give direct Panic constructors a domain-owned code

If an existing shared factory exactly matches the failure semantics, use it:

```ts
return Oops.Panic.Database('searchMemories', { cause });
return Oops.Panic.ExternalService('redis', details, { cause });
return Oops.Panic.Config('INFRA_REDIS_URL is required');
```

Otherwise keep the consumer-owned construction and add a stable code owned by
that consumer:

```ts
return new Oops.Panic({
  errorCode: ErrorCodes.EXTERNAL_SERVICE_ERROR,
  oopsCode: 'LOCK01',
  userMessage: '系统繁忙，请稍后重试',
  internalDetails: `Lock: ${details}`,
  provider: 'lock',
  cause,
});
```

Do not allocate a new shared `GNxx` code in consumer code. Preserve
`httpStatus`, `errorCode`, user message, internal details, provider, and `cause`
unless a separately reviewed contract change authorizes different behavior.

### AI migration contract

An AI agent performing a consumer upgrade must:

1. read that repository's nearest `AGENTS.md` and record branch, HEAD, current
   gitlink, nested Libs HEAD, and dirty state before editing;
2. preserve all pre-existing tracked, staged, nested-submodule, and untracked
   user changes;
3. limit the migration to the three source changes above plus the deliberate
   gitlink advance;
4. use a shared Panic factory only when its status, `errorCode`, message,
   details, provider, and cause semantics match; otherwise allocate a
   consumer-owned code;
5. run the zero-reference checks and the repository's normal typecheck, tests,
   and lint;
6. report the exact advanced gitlink and separate local validation from PR/CI,
   merge, deployment, and runtime evidence.

The agent must not modify an embedded Libs checkout in place and then claim the
consumer migrated. The parent repository's recorded gitlink is the version
authority.

### Consumer migration checks

When a consumer repository advances its `libs` gitlink, run these searches
against that consumer head (excluding embedded `libs`, contract checkouts,
dependencies, generated output, dist, build, and coverage):

```sh
rg "Oops\\.NotFound\\s*\\(" . --glob '!**/libs/**' --glob '!**/contract*/**' --glob '!**/node_modules/**'
rg "oops-factories" . --glob '!**/libs/**' --glob '!**/contract*/**' --glob '!**/node_modules/**'
rg -U "new\\s+Oops\\.Panic\\s*\\(\\s*\\{" . --glob '!**/libs/**' --glob '!**/contract*/**' --glob '!**/node_modules/**'
```

The third search is a review list rather than a zero-result assertion. Every
result must include a deliberate non-empty `oopsCode` or be replaced by a
semantically matching shared factory.

There is no data migration. Rollback means restoring the consumer's previous
source and exact Libs gitlink.
