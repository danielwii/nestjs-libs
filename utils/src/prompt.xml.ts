/**
 * ===============================
 * Prompt System V3
 * ===============================
 *
 * 简化的 Prompt 构建系统，将内容构建与输出要求分离。
 *
 * ## 设计理念
 * - PromptBuilder.from(config): 首选的声明式内容构建入口
 * - Prompt: 只读的可渲染契约，不允许直接构造
 * - Schema: 交给 AI SDK，不在 prompt 中描述
 *
 * ## 使用示例
 *
 * ```typescript
 * // 1. 构建 Prompt
 * const prompt = PromptBuilder.from({
 *   id: 'analyzer',
 *   version: '1.0',
 *   role: '情感分析专家',
 *   objective: '分析用户情感',
 *   instructions: '识别主要情感',
 *   contexts: [{ title: 'user_input', content: msg }],
 *   language: 'zh-Hans-CN',
 * });
 *
 * // 2a. 纯文本输出（直接传入 LLM.generateText 的 CompiledInstructions 边界）
 * const compiled = prompt.compile({ timezone: 'Asia/Shanghai' });
 *
 * await LLM.generateText({
 *   id: 'analyzer-text',
 *   model: 'openrouter:grok-4.3',
 *   instructions: compiled,
 *   messages,
 * });
 *
 * // 2b. Schema 输出 - Schema 与验证交给 AI SDK
 * const userSchema = z.object({ emotion: z.string() });
 *
 * await LLM.generateObject({
 *   id: 'analyzer-object',
 *   model: 'openrouter:grok-4.3',
 *   instructions: prompt.compile({ timezone: 'Asia/Shanghai' }),
 *   messages,
 *   schema: userSchema,
 * });
 * ```
 */

import { Oops } from '@app/nest/exceptions/oops';
import { getAppLogger } from '@app/utils/app-logger';

import { formatPromptLanguageLabel } from './locale';
import { formatLocalDateTime, TimeSensitivity } from './prompt';
import { escapePromptStructure } from './prompt.safety';
import { estimateTokens } from './tokenizer';

import type { PromptDateTime } from './prompt';

// ==================== Types ====================

type PriorityLabel = 'critical' | 'high' | 'medium' | 'low';
/**
 * Policy controlling how the `<language>` block is rendered:
 * - `'dialogue'` (default): mirrors the dominant language/script of the user's current message, using `language` as a fallback and honoring `languageStanding`.
 * - `'fixed-dialogue'`: locks user-facing reply language to the required non-empty `language` (trimmed at `build()`); ignores `languageStanding`.
 * - `'system-output'`: locks generated artifact/storage/UI output language to `language`; ignores `languageStanding`.
 */
export type PromptLanguagePolicy = 'dialogue' | 'fixed-dialogue' | 'system-output';

/** Renders the `<language>` block with explicit three-policy branching (`dialogue` / `fixed-dialogue` / `system-output`). */
function renderLanguagePart(
  language: string | undefined,
  languagePolicy: PromptLanguagePolicy | undefined,
  languageStanding: string | undefined,
): string {
  const languageLabel = language && formatPromptLanguageLabel(language);
  const effectivePolicy: PromptLanguagePolicy = languagePolicy ?? 'dialogue';
  if (effectivePolicy === 'system-output') {
    if (!language) return '';
    return `<language priority="critical">System output language: "${languageLabel}". Use this language for generated content intended for storage, cards, or other UI output. Preserve proper nouns and verbatim source text. Use another language only when the task or output contract explicitly requires translated text.</language>`;
  }
  if (effectivePolicy === 'fixed-dialogue') {
    return `<language priority="critical">Response language: "${languageLabel}". Always write your reply to the user in this language (and the script named here, if any), regardless of the language of structured inputs, field names, or stored records in the context.</language>`;
  }
  const dominantLanguage = `dominant language of the user's current message: judge dominance by the whole message body — occasional foreign words, loanwords, proper nouns, or short quoted phrases never switch the reply language by themselves. Keep the writing script of that message as well: answer Traditional Chinese in Traditional and Simplified Chinese in Simplified. Honor explicit requests to use another language or script (e.g., "Please speak Spanish"). An explicit request takes precedence over the dominant language and script of the current message. Unless the request itself names a scope or duration (e.g., "answer only this question in French"), it stays in effect until the user makes a new explicit request — simply continuing to speak another language is not a revocation. For translation queries ("how do you say X in Y"), the translation target named in the query is content, not a language request: determine the reply language by the same rules above and embed only the requested translation.`;
  const languageInstruction = languageLabel
    ? `Preferred response language: "${languageLabel}". Use it when the user's message gives no clear language signal. If the message is in that language but its script is unclear, use the script named here, if any. Otherwise reply in the ${dominantLanguage}`
    : `Reply in the ${dominantLanguage}`;
  // standing 与 language 是独立两层: 任一层存在即渲染 <language> 块, 只组合存在的部分
  const standingPart = languageStanding
    ? `Standing language request (it takes precedence over the dominant language and script of the current message${language ? ' and over the configured fallback above' : ''}, and stays in effect until the user makes a new explicit request): ${languageStanding}`
    : '';
  const includeInstruction = Boolean(language) || languagePolicy === 'dialogue' || Boolean(standingPart);
  if (!includeInstruction) return '';
  // 顺序: 有 configured 时指令在前(standing 引用的 "configured fallback above" 才成立);
  // standing-only / explicit-dialogue 时 standing 在前
  const languageParts = language ? [languageInstruction, standingPart] : [standingPart, languageInstruction];
  return `<language priority="critical">${languageParts.filter(Boolean).join(' ')}</language>`;
}

/** 数字 priority → label（90+ critical, 70+ high, 50+ medium, <50 low） */
function numericPriorityLabel(p: number): PriorityLabel {
  if (p >= 90) return 'critical';
  if (p >= 70) return 'high';
  if (p >= 50) return 'medium';
  return 'low';
}

export interface ContextSection {
  /** Slot ID（用于日志追踪） */
  id?: string;
  title: string;
  content?: string | number;
  /** 数字优先级（自动转 label）或字符串 label */
  priority?: number | PriorityLabel;
  purpose?: string;
  /** 行动指南（来自 ContextSlot strategy 层） */
  strategy?: string;
}

export interface Example {
  title?: string;
  content: string;
}

export interface PromptData {
  role: string;
  objective: string;
  style?: string;
  tone?: string;
  audience?: string;
  instructions: string[];
  rules: string[];
  examples: Example[];
  sections: ContextSection[];
  output?: string;
  /** A BCP-47 tag, rendered as its English name (`formatPromptLanguageLabel`); any other text is rendered as it is. */
  language?: string;
  languagePolicy?: PromptLanguagePolicy;
  /**
   * Standing language passage supplied by the consuming product (a short
   * imperative request, e.g. from `renderStandingLanguagePreference`).
   * Rendered verbatim into the `<language>` block (`dialogue` policy only; ignored by `fixed-dialogue` and `system-output`);
   * libs never parses or rewrites it. Absent → byte-identical render.
   */
  languageStanding?: string;
  /** 最终约束文本，插在 </context> 之后、footer 之前（U-shaped attention 尾部高权重区） */
  epilogue?: string;
}

interface RenderOptions {
  timezone?: string | null;
  sensitivity?: TimeSensitivity;
  /** Deterministic clock injection for evals/replays. Defaults to the current instant. */
  /** Time for the trailing `Now:` line. Omit = current time; `null` = no Now line (time supplied per turn via `decorateWithNow`). */
  now?: PromptDateTime | null;
  /** Whether to output token metrics in the log */
  verbose?: boolean;
}

/**
 * Token Metrics for a rendered prompt
 */
export interface PromptMetrics {
  readonly id: string;
  readonly metaTokens: number;
  readonly sectionTokens: Record<string, number>;
  readonly totalContextTokens: number;
  readonly totalTokens: number;
}

// ==================== Compiled Instructions Envelope ====================

const compiledInstructionsSymbol: unique symbol = Symbol('nestjs-libs.compiledInstructions');
const validCompiledInstructions = new WeakSet<object>();

export type BuiltPromptNowMode = 'embedded-now' | 'per-turn-now' | 'timeless';

export interface BuiltPrompt<Mode extends BuiltPromptNowMode = BuiltPromptNowMode> {
  readonly [compiledInstructionsSymbol]: true;
  readonly kind: 'built';
  readonly nowMode: Mode;
  readonly text: string;
}

export interface StatelessInstructions {
  readonly [compiledInstructionsSymbol]: true;
  readonly kind: 'stateless';
  readonly id: string;
  readonly text: string;
}

export type CompiledInstructions = BuiltPrompt | StatelessInstructions;

export interface CompileEmbeddedNowOptions {
  readonly nowMode?: 'embedded-now';
  /** Non-empty valid timezone (validated via normalizeTimezone; invalid throws OopsError). */
  readonly timezone: string;
  /** Instant for the trailing Now line; omit for current clock. Passing null is forbidden. */
  readonly now?: PromptDateTime;
  readonly sensitivity?: TimeSensitivity;
  readonly verbose?: boolean;
}

export interface CompilePerTurnNowOptions {
  readonly nowMode: 'per-turn-now';
  readonly timezone?: null;
  readonly now?: null;
  readonly verbose?: boolean;
}

export interface CompileTimelessOptions {
  readonly nowMode: 'timeless';
  readonly timezone?: null;
  readonly now?: null;
  readonly sensitivity?: TimeSensitivity;
  readonly verbose?: boolean;
}

type CompileOptions = CompileEmbeddedNowOptions | CompilePerTurnNowOptions | CompileTimelessOptions;

function sealBuiltPrompt<Mode extends BuiltPromptNowMode>(nowMode: Mode, text: string): BuiltPrompt<Mode> {
  const envelope = {
    kind: 'built' as const,
    nowMode,
    text,
  };
  Object.defineProperty(envelope, compiledInstructionsSymbol, {
    value: true as const,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  validCompiledInstructions.add(envelope);
  return Object.freeze(envelope) as BuiltPrompt<Mode>;
}

function sealStatelessInstructions(id: string, text: string): StatelessInstructions {
  const envelope = {
    kind: 'stateless' as const,
    id,
    text,
  };
  Object.defineProperty(envelope, compiledInstructionsSymbol, {
    value: true as const,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  validCompiledInstructions.add(envelope);
  return Object.freeze(envelope) as StatelessInstructions;
}

/** Runtime guard verifying that `value` is a sealed, frozen `CompiledInstructions` envelope created by this module. */
export function isCompiledInstructions(value: unknown): value is CompiledInstructions {
  if (typeof value !== 'object' || value === null) return false;
  if (!validCompiledInstructions.has(value) || !Object.isFrozen(value)) return false;
  const candidate = value as {
    readonly [compiledInstructionsSymbol]?: unknown;
    readonly kind?: unknown;
    readonly text?: unknown;
    readonly nowMode?: unknown;
    readonly id?: unknown;
  };
  if (candidate[compiledInstructionsSymbol] !== true || typeof candidate.text !== 'string') return false;
  if (candidate.kind === 'built') {
    return (
      candidate.nowMode === 'embedded-now' || candidate.nowMode === 'per-turn-now' || candidate.nowMode === 'timeless'
    );
  }
  if (candidate.kind === 'stateless') {
    return typeof candidate.id === 'string';
  }
  return false;
}

function assertCompiledInstructions(value: unknown, caller: string): asserts value is CompiledInstructions {
  if (!isCompiledInstructions(value)) {
    throw Oops.Panic.Invariant(
      `${caller}: expected a frozen CompiledInstructions envelope from Prompt.compile, embeddedNowInstructions, or statelessInstructions`,
    );
  }
}

/**
 * Seal a custom-built XML prompt that already embeds a `<now` anchor as `BuiltPrompt<'embedded-now'>`.
 * `id` is used exclusively for `OopsError` diagnostics/telemetry; the returned envelope keeps the uniform `BuiltPrompt` shape.
 */
export function embeddedNowInstructions(input: {
  readonly id: string;
  readonly text: string;
}): BuiltPrompt<'embedded-now'> {
  if (typeof input.id !== 'string' || input.id.trim().length === 0) {
    throw Oops.Panic.Invariant('embeddedNowInstructions: id must be a non-empty string');
  }
  if (typeof input.text !== 'string' || !input.text.includes('<now')) {
    throw Oops.Panic.Invariant(
      `embeddedNowInstructions(${input.id}): text must contain a <now tag for embedded-now mode`,
    );
  }
  return sealBuiltPrompt('embedded-now', input.text);
}

/** Seal static/timeless instructions that do not originate from `PromptBuilder`. */
export function statelessInstructions(input: { readonly id: string; readonly text: string }): StatelessInstructions {
  if (typeof input.id !== 'string' || input.id.trim().length === 0) {
    throw Oops.Panic.Invariant('statelessInstructions: id must be a non-empty string');
  }
  if (typeof input.text !== 'string') {
    throw Oops.Panic.Invariant(`statelessInstructions(${input.id}): text must be a string`);
  }
  return sealStatelessInstructions(input.id, input.text);
}

/** Transform the text of a sealed `CompiledInstructions` envelope while preserving its kind, mode, and seal. */
export function mapCompiledInstructions<T extends CompiledInstructions>(
  compiled: T,
  transform: (raw: string) => string,
): T {
  assertCompiledInstructions(compiled, 'mapCompiledInstructions');
  const nextText = transform(compiled.text);
  if (typeof nextText !== 'string') {
    throw Oops.Panic.Invariant('mapCompiledInstructions: transform must return a string');
  }
  if (compiled.kind === 'built') {
    return sealBuiltPrompt(compiled.nowMode, nextText) as T;
  }
  return sealStatelessInstructions(compiled.id, nextText) as T;
}

/** Append an appendix string to a sealed `BuiltPrompt` while preserving its `nowMode` and seal. */
export function appendBuiltPrompt<Mode extends BuiltPromptNowMode>(
  base: BuiltPrompt<Mode>,
  appendix: string,
): BuiltPrompt<Mode> {
  assertCompiledInstructions(base, 'appendBuiltPrompt');
  const envelope = base as CompiledInstructions;
  if (envelope.kind !== 'built') {
    throw Oops.Panic.Invariant('appendBuiltPrompt: expected a BuiltPrompt');
  }
  if (typeof appendix !== 'string') {
    throw Oops.Panic.Invariant('appendBuiltPrompt: appendix must be a string');
  }
  if (appendix.length === 0) return base;
  return sealBuiltPrompt(envelope.nowMode as Mode, `${envelope.text}${appendix}`);
}

/** Append an appendix string to any sealed `CompiledInstructions` while preserving its kind, mode, and seal. */
export function appendCompiledInstructions<T extends CompiledInstructions>(base: T, appendix: string): T {
  assertCompiledInstructions(base, 'appendCompiledInstructions');
  if (typeof appendix !== 'string') {
    throw Oops.Panic.Invariant('appendCompiledInstructions: appendix must be a string');
  }
  if (appendix.length === 0) return base;
  return mapCompiledInstructions(base, (raw) => `${raw}${appendix}`);
}

// ==================== Prompt Contract ====================

/**
 * Renderable Prompt contract returned by PromptBuilder.
 *
 * Construction is intentionally module-owned so callers cannot bypass
 * PromptBuilder.from() / PromptBuilder.build() invariants with `new Prompt(...)`.
 */
export interface Prompt {
  readonly id: string;
  readonly version: string;
  readonly data: PromptData;
  compile(options: CompileEmbeddedNowOptions): BuiltPrompt<'embedded-now'>;
  compile(options: CompilePerTurnNowOptions): BuiltPrompt<'per-turn-now'>;
  compile(options: CompileTimelessOptions): BuiltPrompt<'timeless'>;
}

class XmlPrompt implements Prompt {
  readonly id: string;
  readonly version: string;
  readonly data: PromptData;
  private static readonly logger = getAppLogger('Prompt');

  constructor(id: string, version: string, data: PromptData) {
    this.id = id;
    this.version = version;
    this.data = structuredClone(data);
  }

  compile(options: CompileEmbeddedNowOptions): BuiltPrompt<'embedded-now'>;
  compile(options: CompilePerTurnNowOptions): BuiltPrompt<'per-turn-now'>;
  compile(options: CompileTimelessOptions): BuiltPrompt<'timeless'>;
  compile(options: CompileOptions): BuiltPrompt {
    const rawOptions = options as unknown as {
      readonly nowMode?: unknown;
      readonly timezone?: unknown;
      readonly now?: unknown;
      readonly sensitivity?: TimeSensitivity;
      readonly verbose?: boolean;
    };
    const mode = rawOptions.nowMode ?? 'embedded-now';
    if (mode === 'embedded-now') {
      if (rawOptions.now === null) {
        throw Oops.Panic.Config('Prompt.compile(embedded-now): now cannot be null');
      }
      const text = this.renderText({
        timezone: rawOptions.timezone as string,
        now: rawOptions.now as PromptDateTime | undefined,
        sensitivity: rawOptions.sensitivity,
        verbose: rawOptions.verbose,
      });
      return sealBuiltPrompt('embedded-now', text);
    }

    if (mode !== 'per-turn-now' && mode !== 'timeless') {
      const modeDesc = typeof mode === 'string' ? mode : typeof mode;
      throw Oops.Panic.Config(`Prompt.compile: unsupported nowMode=${modeDesc}`);
    }

    if (
      (rawOptions.timezone !== undefined && rawOptions.timezone !== null) ||
      (rawOptions.now !== undefined && rawOptions.now !== null)
    ) {
      throw Oops.Panic.Config(`Prompt.compile(${mode}): timezone and now must be omitted or null`);
    }

    const text = this.renderText({
      timezone: undefined,
      now: null,
      sensitivity: mode === 'timeless' ? rawOptions.sensitivity : undefined,
      verbose: rawOptions.verbose,
    });
    return sealBuiltPrompt(mode, text);
  }

  private renderText(options: RenderOptions = {}): string {
    const { timezone, sensitivity = TimeSensitivity.Minute, now, verbose = false } = options;

    const sections = this.data.sections;
    const sectionMetrics: Record<string, number> = {};

    // 1. Render Meta (everything except sections)
    const rolePart = this.data.role ? `<role priority="critical">${this.data.role}</role>` : '';
    const objectivePart = this.data.objective
      ? `<objective priority="critical">${this.data.objective}</objective>`
      : '';
    const stylePart = this.data.style ? `<style>${this.data.style}</style>` : '';
    const tonePart = this.data.tone ? `<tone>${this.data.tone}</tone>` : '';
    const audiencePart = this.data.audience ? `<audience>${this.data.audience}</audience>` : '';
    const outputPart = this.data.output ? `<output priority="high">${this.data.output}</output>` : '';
    const languagePart = renderLanguagePart(this.data.language, this.data.languagePolicy, this.data.languageStanding);

    const instructionsPart = this.data.instructions.length
      ? `<instructions priority="high">\n${this.data.instructions
          .map((instruction) =>
            instruction
              .split('\n')
              .map((line) => `  ${line}`)
              .join('\n'),
          )
          .join('\n\n')}\n</instructions>`
      : '';

    const rulesPart = this.data.rules.length
      ? `<rules priority="critical">\n${this.data.rules.join('\n')}\n</rules>`
      : '';

    const examplesPart = this.data.examples.length
      ? `<examples strict="For inspiration only, not to be used as output or reference">\n${this.data.examples
          .map((example) => {
            const title = example.title ? ` title="${example.title}"` : '';
            return `  <example${title}>\n    <content>${example.content}</content>\n  </example>`;
          })
          .join('\n')}\n</examples>`
      : '';

    const metaXml = [
      rolePart,
      objectivePart,
      stylePart,
      tonePart,
      audiencePart,
      instructionsPart,
      rulesPart,
      examplesPart,
      outputPart,
    ]
      .filter(Boolean)
      .join('\n');

    const metaTokens = estimateTokens(metaXml);

    // 2. Render Context Sections
    const renderedSections: string[] = [];
    let totalContextTokens = 0;
    for (const section of sections) {
      // 默认转义，不靠调用方记得调：section 内容几乎总是外部可控文本（用户原话、网页、
      // 邮件正文、日历标题），忘一次就是一个注入口子。幂等，已转义的值不会被二次处理。
      const baseContent = section.content === undefined ? '<empty />' : escapePromptStructure(String(section.content));
      const content = section.strategy ? `${baseContent}\n（${section.strategy}）` : baseContent;
      const label = typeof section.priority === 'number' ? numericPriorityLabel(section.priority) : section.priority;
      const priority = label ? ` priority="${label}"` : '';
      const purpose = section.purpose ? ` purpose="${section.purpose}"` : '';
      const sectionXml = `  <section name="${section.title}"${priority}${purpose}>${content}</section>`;
      renderedSections.push(sectionXml);
      const tokens = estimateTokens(sectionXml);
      const key = section.id ? `${section.id}(${section.title})` : section.title;
      sectionMetrics[label ? `${key}[${label}]` : key] = tokens;
      totalContextTokens += tokens;
    }
    const contextXml = renderedSections.length > 0 ? `<context>\n${renderedSections.join('\n')}\n</context>` : '';

    // 3. Final Composition
    const timestamp = now === null ? undefined : formatLocalDateTime(now, sensitivity, timezone);

    const epiloguePart = this.data.epilogue ? `<epilogue priority="critical">${this.data.epilogue}</epilogue>` : '';

    const fullPrompt = [
      `[${this.id}:${this.version}]`,
      '------',
      metaXml,
      contextXml,
      epiloguePart,
      languagePart,
      '------',
      'When responding, always consider all context items, and always prioritize higher-priority items first: critical > high > medium > low.',
      timestamp ? `Now:${timestamp}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    if (verbose) {
      const totalTokens = estimateTokens(fullPrompt);
      XmlPrompt.logger
        .info`#render [${this.id}:${this.version}] meta=${metaTokens} context=${totalContextTokens} total=${totalTokens} details=${sectionMetrics}`;
    }

    return fullPrompt;
  }
}

// ==================== PromptBuilder ====================

/**
 * PromptBuilder 配置（用于 from() 静态方法）
 */
export interface PromptConfig {
  id: string;
  version?: string;
  role: string;
  objective: string;
  style?: string;
  tone?: string;
  audience?: string;
  instructions?: string | string[];
  rules?: string | string[];
  examples?: Example[];
  contexts?: ContextSection[];
  output?: string;
  language?: string;
  /** Dialogue follows the current user; fixed-dialogue locks user replies to the required language; system-output locks generated artifact content. */
  languagePolicy?: PromptLanguagePolicy;
  /** Standing language passage (see PromptData.languageStanding). Rendered verbatim into the `<language>` block (dialogue policy only; ignored by fixed-dialogue and system-output). */
  languageStanding?: string;
  /** 最终约束文本，插在 </context> 之后、footer 之前（U-shaped attention 尾部高权重区） */
  epilogue?: string;
}

/**
 * Prompt 构建器 - 首选 JSON 配置；链式 API 保留兼容
 *
 * @example
 * ```typescript
 * // 首选：JSON 配置
 * const prompt = PromptBuilder.from({
 *   id: 'analyzer',
 *   version: '1.0',
 *   role: '情感分析专家',
 *   objective: '分析用户情感',
 *   instructions: '识别主要情感',
 * });
 *
 * // 兼容：既有链式调用
 * const legacyPrompt = new PromptBuilder('analyzer', '1.0')
 *   .role('情感分析专家')
 *   .objective('分析用户情感')
 *   .build();
 * ```
 */
export class PromptBuilder {
  private readonly _id: string;
  private readonly _version: string;
  private _role: string = '';
  private _objective: string = '';
  private _style?: string;
  private _tone?: string;
  private _audience?: string;
  private _instructions: string[] = [];
  private _rules: string[] = [];
  private _examples: Example[] = [];
  private _sections: ContextSection[] = [];
  private _output?: string;
  private _language?: string;
  private _languagePolicy?: PromptLanguagePolicy;
  private _languageStanding?: string;
  private _epilogue?: string;

  constructor(id: string, version: string = '1.0') {
    this._id = id;
    this._version = version;
  }

  /**
   * 从配置对象创建 Prompt（快捷方式）
   */
  static from(config: PromptConfig): Prompt {
    const builder = new PromptBuilder(config.id, config.version ?? '1.0');

    builder.role(config.role);
    builder.objective(config.objective);

    if (config.style) builder.style(config.style);
    if (config.tone) builder.tone(config.tone);
    if (config.audience) builder.audience(config.audience);
    if (config.language || config.languagePolicy) builder.language(config.language, config.languagePolicy);
    if (config.languageStanding) builder.languageStanding(config.languageStanding);

    // instructions: string | string[]
    if (config.instructions) {
      if (Array.isArray(config.instructions)) {
        builder.instructions(config.instructions);
      } else {
        builder.instruction(config.instructions);
      }
    }

    // rules: string | string[]
    if (config.rules) {
      if (Array.isArray(config.rules)) {
        builder.rules(config.rules);
      } else {
        builder.rule(config.rules);
      }
    }

    if (config.examples) builder.examples(config.examples);
    if (config.contexts) builder.contexts(config.contexts);
    if (config.output) builder.output(config.output);
    if (config.epilogue) builder.epilogue(config.epilogue);

    return builder.build();
  }

  role(role: string): this {
    this._role = role;
    return this;
  }

  objective(objective: string): this {
    this._objective = objective;
    return this;
  }

  style(style: string): this {
    this._style = style;
    return this;
  }

  tone(tone: string): this {
    this._tone = tone;
    return this;
  }

  audience(audience: string): this {
    this._audience = audience;
    return this;
  }

  instruction(text: string): this {
    if (text) {
      this._instructions.push(text);
    }
    return this;
  }

  instructions(texts: string[]): this {
    texts.forEach((t) => this.instruction(t));
    return this;
  }

  rule(text: string): this {
    if (text) {
      this._rules.push(text);
    }
    return this;
  }

  rules(texts: string[]): this {
    texts.forEach((t) => this.rule(t));
    return this;
  }

  example(example: Example): this {
    if (example.content) {
      this._examples.push({ ...example });
    }
    return this;
  }

  examples(exampleList: Example[]): this {
    exampleList.forEach((e) => this.example(e));
    return this;
  }

  context(section: ContextSection): this {
    this._sections.push({ ...section });
    return this;
  }

  contexts(sections: ContextSection[]): this {
    sections.forEach((s) => this.context(s));
    return this;
  }

  language(lang?: string, policy: PromptLanguagePolicy = 'dialogue'): this {
    this._language = lang;
    this._languagePolicy = policy;
    return this;
  }

  languageStanding(text: string): this {
    this._languageStanding = text;
    return this;
  }

  output(text: string): this {
    this._output = text;
    return this;
  }

  /** 最终约束文本（U-shaped attention 尾部高权重区） */
  epilogue(text: string): this {
    this._epilogue = text;
    return this;
  }

  /**
   * 构建 Prompt 实例
   */
  build(): Prompt {
    if (!this._role) {
      throw Oops.Panic.Config('PromptBuilder: role is required');
    }
    if (!this._objective) {
      throw Oops.Panic.Config('PromptBuilder: objective is required');
    }

    let language = this._language;
    if (this._languagePolicy === 'fixed-dialogue') {
      const trimmed = this._language?.trim();
      if (!trimmed) {
        throw Oops.Panic.Config(
          'PromptBuilder: language is required and cannot be blank when languagePolicy is "fixed-dialogue"',
        );
      }
      language = trimmed;
    }

    const data: PromptData = {
      role: this._role,
      objective: this._objective,
      style: this._style,
      tone: this._tone,
      audience: this._audience,
      instructions: [...this._instructions],
      rules: [...this._rules],
      examples: this._examples.map((e) => ({ ...e })),
      sections: this._sections.map((s) => ({ ...s })),
      output: this._output,
      language,
      languagePolicy: this._languagePolicy,
      languageStanding: this._languageStanding,
      epilogue: this._epilogue,
    };

    return new XmlPrompt(this._id, this._version, data);
  }
}

/**
 * Canonical standing-preference passage for product skills (optional to use).
 * `language` is a human-readable name (`Traditional Chinese`, `中文`); `formatPromptLanguageLabel` makes one from a tag.
 * Products with their own wording may pass any passage text via the
 * `languageStanding` field instead — the contract is the slot, not the wording.
 */
export function renderStandingLanguagePreference(language: string): string {
  return `The user explicitly asked you to speak ${language} with them — treat this as a standing request.`;
}

// ==================== Re-exports ====================

export { TimeSensitivity };
