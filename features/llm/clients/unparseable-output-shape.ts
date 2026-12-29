/**
 * Closed-set structural summary for unparseable JSON responses (`NoObjectGeneratedError`
 * caused by `JSONParseError`).
 *
 * Why not reuse `extractFirstJsonObject` from `utils/src/json-loose.ts`:
 * that helper strips markdown code fences up front and returns only the first extracted
 * object, so it discards the evidence needed for `topLevelObjects` and `charsAfterFirstObject`.
 *
 * Never returns raw text excerpts or error messages.
 */

import { findNoObjectGeneratedError } from './error-diagnostics';

import { isParsableJson } from '@ai-sdk/provider-utils';
import { JSONParseError } from 'ai';

const MAX_COUNTED_OBJECTS = 5;

/** Closed-set structural diagnostics extracted from unparseable model JSON output. */
export interface UnparseableOutputShape {
  /**
   * Classification of `text.trim()`'s opening token.
   * Invariant: closed union derived without retaining any raw text substring.
   */
  startsWith: 'object' | 'array' | 'fence' | 'other' | 'empty';
  /**
   * Whether the raw output contains a markdown code-fence marker (`` ``` ``).
   * Why: distinguishes fenced JSON responses from bare malformed JSON.
   */
  hasCodeFence: boolean;
  /**
   * Number of complete top-level `{...}` blocks found in the output.
   * Invariant: integer in `[0, MAX_COUNTED_OBJECTS]` (capped at 5).
   */
  topLevelObjects: number;
  /**
   * Character count between the end of the first complete top-level `{...}` block
   * and `text.trimEnd().length`.
   * Invariant: `null` when no complete top-level object exists; otherwise `>= 0`.
   */
  charsAfterFirstObject: number | null;
  /**
   * Whether the first complete top-level `{...}` slice passes `isParsableJson`.
   * Invariant: `null` when no complete top-level object exists.
   */
  firstObjectParses: boolean | null;
  /**
   * Whether any string literal inside a top-level object contains an unescaped `\n` or `\r`.
   * Why: identifies bare-newline JSON syntax errors commonly emitted by some providers.
   */
  hasBareNewlineInString: boolean;
}

function classifyStartsWith(text: string): UnparseableOutputShape['startsWith'] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 'empty';
  if (trimmed.startsWith('{')) return 'object';
  if (trimmed.startsWith('[')) return 'array';
  if (trimmed.startsWith('```')) return 'fence';
  return 'other';
}

function analyzeUnparseableOutputText(text: string): UnparseableOutputShape {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let topLevelObjects = 0;
  let firstStart = -1;
  let firstEnd = -1;
  let hasBareNewlineInString = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);

    if (depth === 0) {
      if (ch === '{') {
        depth = 1;
        if (firstStart === -1) {
          firstStart = i;
        }
      }
      continue;
    }

    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
        continue;
      }
      if (ch === '\n' || ch === '\r') {
        hasBareNewlineInString = true;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        if (topLevelObjects < MAX_COUNTED_OBJECTS) {
          topLevelObjects += 1;
        }
        if (firstEnd === -1) {
          firstEnd = i + 1;
        }
      }
    }
  }

  const hasFirstObject = firstStart !== -1 && firstEnd !== -1;
  const charsAfterFirstObject = hasFirstObject ? text.trimEnd().length - firstEnd : null;
  const firstObjectParses = hasFirstObject ? isParsableJson(text.slice(firstStart, firstEnd)) : null;

  return {
    startsWith: classifyStartsWith(text),
    hasCodeFence: text.includes('```'),
    topLevelObjects,
    charsAfterFirstObject,
    firstObjectParses,
    hasBareNewlineInString,
  };
}

/**
 * Inspect a `NoObjectGeneratedError` (unwrapping nested chains via `findNoObjectGeneratedError`)
 * and return a closed-set structural summary when `cause` is a `JSONParseError` and `text` is a string.
 * Returns `undefined` for all other error kinds or when no raw text is present.
 */
export function describeUnparseableOutputShape(error: unknown): UnparseableOutputShape | undefined {
  const failure = findNoObjectGeneratedError(error);
  if (failure === undefined || !JSONParseError.isInstance(failure.cause) || typeof failure.text !== 'string') {
    return undefined;
  }
  return analyzeUnparseableOutputText(failure.text);
}

/**
 * Format an `UnparseableOutputShape` as a structured key=value log suffix.
 * Returns `''` when `shape` is `undefined`.
 */
export function formatUnparseableOutputShape(shape: UnparseableOutputShape | undefined): string {
  if (shape === undefined) return '';
  return `, startsWith=${shape.startsWith}, hasCodeFence=${shape.hasCodeFence}, topLevelObjects=${shape.topLevelObjects}, charsAfterFirstObject=${shape.charsAfterFirstObject ?? 'null'}, firstObjectParses=${shape.firstObjectParses ?? 'null'}, hasBareNewlineInString=${shape.hasBareNewlineInString}`;
}
