import { ErrorCodes } from './error-codes';

import type { ErrorCodeValue } from './error-codes';

/** The language every sentence in this file is written in. Translations belong to the product's i18n catalog. */
export const PRESET_ERROR_SOURCE_LOCALE = 'zh-Hans';

const INPUT = '无法处理这个请求，请检查后重试';
const CONFLICT = '操作冲突，请重试';
const BUSINESS = '暂时无法完成这项操作';
const FORBIDDEN = '无权访问';
const RATE_LIMITED = '请求过于频繁，请稍后再试';
const EXTERNAL = '服务暂时不可用，请稍后重试';
const SYSTEM = '系统繁忙，请稍后重试';

/**
 * What a user is told when an error has no text of its own that may be shown: one sentence per error category.
 * A new `ErrorCodes` member without a sentence is a type error. Categories do not reuse a factory's sentence by
 * reference: a factory speaks for one code (`0x0304AI02` names the AI service), a category for all of them.
 */
export const PRESET_ERROR_SOURCE: Readonly<Record<ErrorCodeValue, string>> = {
  [ErrorCodes.CLIENT_INPUT_ERROR]: INPUT,
  [ErrorCodes.CLIENT_VALIDATION_FAILED]: INPUT,
  [ErrorCodes.CLIENT_AUTH_REQUIRED]: '验证未通过，请重试',
  [ErrorCodes.CLIENT_PERMISSION_DENIED]: FORBIDDEN,
  [ErrorCodes.CLIENT_RATE_LIMITED]: RATE_LIMITED,
  [ErrorCodes.CLIENT_RESOURCE_CONFLICT]: CONFLICT,
  [ErrorCodes.BUSINESS_RULE_VIOLATION]: BUSINESS,
  [ErrorCodes.BUSINESS_QUOTA_EXCEEDED]: BUSINESS,
  [ErrorCodes.BUSINESS_OPERATION_FORBIDDEN]: BUSINESS,
  [ErrorCodes.BUSINESS_DATA_CONFLICT]: CONFLICT,
  [ErrorCodes.BUSINESS_WORKFLOW_ERROR]: BUSINESS,
  [ErrorCodes.EXTERNAL_API_AUTH_FAILED]: EXTERNAL,
  [ErrorCodes.EXTERNAL_API_UNAVAILABLE]: EXTERNAL,
  [ErrorCodes.EXTERNAL_API_TIMEOUT]: EXTERNAL,
  [ErrorCodes.EXTERNAL_API_QUOTA]: EXTERNAL,
  [ErrorCodes.EXTERNAL_SERVICE_ERROR]: EXTERNAL,
  [ErrorCodes.SYSTEM_DATABASE_ERROR]: SYSTEM,
  [ErrorCodes.SYSTEM_CONFIG_ERROR]: SYSTEM,
  [ErrorCodes.SYSTEM_LOGIC_ERROR]: SYSTEM,
  [ErrorCodes.SYSTEM_RESOURCE_EXHAUSTED]: SYSTEM,
  [ErrorCodes.SYSTEM_INTERNAL_ERROR]: SYSTEM,
  [ErrorCodes.DATA_CORRUPTION]: SYSTEM,
  [ErrorCodes.DATA_CONSISTENCY_ERROR]: SYSTEM,
  [ErrorCodes.DATA_MIGRATION_NEEDED]: SYSTEM,
  [ErrorCodes.DATA_VERSION_MISMATCH]: CONFLICT,
};

export type HttpStatusClass = '400' | '401' | '403' | '404' | '409' | '413' | '422' | '429' | '4xx' | '5xx';

/**
 * The same for framework exceptions (Nest `HttpException` family), chosen by HTTP status. Their error code cannot
 * choose the sentence: `toErrorDescriptor` maps a 404 to `CLIENT_AUTH_REQUIRED`, and clients may read that code.
 */
export const PRESET_HTTP_SOURCE: Readonly<Record<HttpStatusClass, string>> = {
  '400': INPUT,
  '401': '认证失败，请重新登录',
  '403': FORBIDDEN,
  '404': '请求的内容不存在',
  '409': CONFLICT,
  '413': '内容太大，请缩小后重试',
  '422': BUSINESS,
  '429': RATE_LIMITED,
  '4xx': INPUT,
  '5xx': SYSTEM,
};

export function httpStatusClass(status: number): HttpStatusClass {
  if (status >= 500) return '5xx';
  const exact = String(status);
  return exact in PRESET_HTTP_SOURCE ? (exact as HttpStatusClass) : '4xx';
}

/** Translation keys only; neither ever goes on the wire. */
export const presetErrorKey = (errorCode: ErrorCodeValue): string => `errors.${errorCode}`;
export const presetHttpKey = (status: HttpStatusClass): string => `errors.http.${status}`;

/** Every preset key with its source sentence, for a product catalog to translate and check completeness against. */
export const PRESET_SOURCE_BY_KEY: Readonly<Record<string, string>> = Object.fromEntries([
  ...Object.values(ErrorCodes).map((code) => [presetErrorKey(code), PRESET_ERROR_SOURCE[code]]),
  ...(Object.keys(PRESET_HTTP_SOURCE) as HttpStatusClass[]).map((s) => [presetHttpKey(s), PRESET_HTTP_SOURCE[s]]),
]) as Record<string, string>;
