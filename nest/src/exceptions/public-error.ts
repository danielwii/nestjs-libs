import { HttpException } from '@nestjs/common';

import { UNKNOWN_ERROR_I18N_KEY } from '@app/nest/common/i18n.interface';

import { isValidErrorCode } from './error-codes';
import { toErrorDescriptor } from './error-descriptor';
import { OopsError } from './oops-error';
import {
  httpStatusClass,
  PRESET_ERROR_SOURCE,
  PRESET_ERROR_SOURCE_LOCALE,
  PRESET_HTTP_SOURCE,
  presetErrorKey,
  presetHttpKey,
} from './preset-error-source';

import { createHash } from 'node:crypto';

import { ZodError } from 'zod';

import type { ErrorCodeValue } from './error-codes';
import type { HttpErrorDescriptor } from './error-descriptor';
import type { PublicMessagePolicy } from '@app/nest/common/i18n.interface';

/**
 * 未识别异常回给客户端的固定文案。
 *
 * 走到兜底分支的异常没有任何一方为它写过对外文案：它的 message 是运行时自己的话
 * （`Cannot read properties of undefined (reading 'trim')`、驱动报文、内部 URL……），
 * 原样回给客户端等于把代码结构和依赖交给探测者（2026-11 CASA 带登录 DAST 在 prod 上
 * 就是这样读到的）。想让用户看到具体原因的异常应当抛 `Oops.*` 或 HttpException。
 * 原始报文与 stack 照旧进日志和 Sentry。
 */
export const UNKNOWN_ERROR_PUBLIC_MESSAGE = 'Internal server error';

/** The text of an error that may leave the service, and how to translate it. */
export interface PublicError {
  /** Looked up first. For a `fixed` sentence no catalog contains it, so the lookup falls through to the source. */
  key: string;
  /** Preset used when `key` has no translation and `source` is not in the user's language. */
  fallbackKey: string;
  source: string;
  /** Set only when the language is known here; otherwise the product's own declaration applies. */
  sourceLocale?: string;
  /** A client or device compares the exact text: do not translate. */
  verbatim?: true;
}

const NO_POLICY: PublicMessagePolicy = {};

/**
 * Decides which text of an error may reach a user, from where the error came from. It never returns `Error.message`:
 * for an `OopsError` that is `internalDetails` when present, and for anything else it is the runtime's or a vendor's
 * own words. Whether a key is registered and which language to show is the translation service's decision.
 */
export function toPublicError(
  error: unknown,
  policy: PublicMessagePolicy = NO_POLICY,
  route: { verbatim: boolean } = { verbatim: false },
): PublicError {
  if (error instanceof OopsError) return fromOops(error, policy, route.verbatim);

  const descriptor = toErrorDescriptor(error);
  if (!descriptor) {
    return {
      key: UNKNOWN_ERROR_I18N_KEY,
      fallbackKey: presetHttpKey('5xx'),
      source: UNKNOWN_ERROR_PUBLIC_MESSAGE,
      sourceLocale: 'en',
    };
  }
  if (error instanceof HttpException) return fromHttpException(descriptor, policy, route.verbatim);

  // Zod, Prisma and fetch errors: the descriptor's sentence is a constant of this library, the category says the same.
  // `code` is a plain string only because a 5xx HttpException, handled above, may carry its own.
  const preset = isValidErrorCode(descriptor.code)
    ? presetByCode(descriptor.code)
    : presetByStatus(descriptor.httpStatus);
  return route.verbatim && error instanceof ZodError
    ? { ...preset, source: descriptor.message, verbatim: true }
    : preset;
}

function fromOops(error: OopsError, policy: PublicMessagePolicy, verbatimRoute: boolean): PublicError {
  const key = `errors.${error.getCombinedCode()}`;
  const fallbackKey = presetErrorKey(error.errorCode);
  const source = error.userMessage;
  if (source.trim().length > 0 && (verbatimRoute || isVerbatim(source, policy))) {
    return { key, fallbackKey, source, verbatim: true };
  }
  if (source.trim().length === 0) return { ...presetByCode(error.errorCode), key };
  return { key, fallbackKey, source };
}

function fromHttpException(
  { httpStatus, message }: HttpErrorDescriptor,
  policy: PublicMessagePolicy,
  verbatimRoute: boolean,
): PublicError {
  const preset = presetByStatus(httpStatus);
  if (verbatimRoute || isVerbatim(message, policy)) return { ...preset, source: message, verbatim: true };
  if (policy.fixed?.has(message)) {
    const hash = createHash('sha256').update(message).digest('hex').slice(0, 16);
    return { key: `errors.builtin.${hash}`, fallbackKey: preset.fallbackKey, source: message };
  }
  return preset;
}

function presetByCode(code: ErrorCodeValue): PublicError {
  const key = presetErrorKey(code);
  return { key, fallbackKey: key, source: PRESET_ERROR_SOURCE[code], sourceLocale: PRESET_ERROR_SOURCE_LOCALE };
}

function presetByStatus(status: number): PublicError {
  const statusClass = httpStatusClass(status);
  const key = presetHttpKey(statusClass);
  return { key, fallbackKey: key, source: PRESET_HTTP_SOURCE[statusClass], sourceLocale: PRESET_ERROR_SOURCE_LOCALE };
}

function isVerbatim(text: string, policy: PublicMessagePolicy): boolean {
  return (policy.verbatim ?? []).some(({ match, kind }) =>
    kind === 'exact' ? text === match : text.startsWith(match),
  );
}

/**
 * The `errors` field repeats the exception's text (`errors: 'Event not found'`, `[{ path, message }]`). Its shape and
 * paths are contract; every sentence in it becomes the one the user is shown. Zod nests the issues of a union under
 * `errors` and those of a record key or map entry under `issues`. An object without a `message` is not an issue this
 * function understands (class-validator's `ValidationError` carries sentences and the rejected value), so it is not sent.
 */
export function toPublicErrors(errors: unknown, publicMessage: string): unknown {
  if (typeof errors === 'string') return publicMessage;
  if (Array.isArray(errors)) return errors.map((item: unknown) => toPublicErrors(item, publicMessage));
  if (typeof errors !== 'object' || errors === null) return errors;
  if (!('message' in errors)) return { message: publicMessage };
  return Object.fromEntries(
    Object.entries(errors).map(([key, value]) => {
      if (key === 'message') return [key, publicMessage];
      return [key, key === 'errors' || key === 'issues' ? toPublicErrors(value, publicMessage) : value];
    }),
  );
}
