import { onelineStack } from './error';

import * as process from 'node:process';
import util from 'node:util';

import JSON5 from 'json5';
import * as _ from 'radash';

/**
 * 主要用于日志中复杂数据结构的打印
 * @param strings
 * @param values
 */
export function f(strings: TemplateStringsArray, ...values: unknown[]): string {
  let result = '';

  for (let i = 0; i < strings.length; i++) {
    result += strings[i] ?? '';
    result += values[i] !== undefined ? r(values[i]) : '';
  }

  return result;
}

export interface RenderValueOptions {
  /**
   * Render as under `NODE_ENV=production`, regardless of `NODE_ENV` / `NO_COLOR`: the renderer adds no ANSI colors and
   * no multi-line dev `util.inspect` (top-level `Error`s and objects become single-line JSON5, circular structures an
   * uncolored compact `util.inspect`). Caller strings pass through unchanged; an outer sink keeps its line single by
   * `JSON.stringify`. Defaults to `NODE_ENV === 'production'`.
   */
  plain?: boolean;
}

export function r(o: unknown, options?: RenderValueOptions): string {
  const plain = options?.plain ?? process.env.NODE_ENV === 'production';
  const noColor = plain || Boolean(process.env.NO_COLOR);

  if (o instanceof Error) {
    if (plain) {
      return JSON5.stringify({ name: o.name, message: o.message, stack: onelineStack(o.stack) });
    }
    // dev: message + stack trace (dim), custom Error name shown if not generic 'Error'
    const prefix = o.name !== 'Error' ? `[${o.name}] ` : '';
    const stack = o.stack
      ? '\n' +
        o.stack
          .split('\n')
          .slice(1) // skip first line (redundant with message)
          .map((line) => `\x1b[2m${line}\x1b[0m`) // dim
          .join('\n')
      : '';
    return `${prefix}${o.message}${stack}`;
  }

  // 原始类型：prod 直接 String，dev 加类型颜色（不加引号）
  if (o === null || o === undefined) {
    return noColor ? String(o) : `\x1b[2m${String(o)}\x1b[0m`;
  }
  if (typeof o !== 'object') {
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- 日志场景：unknown 窄化后的原始类型转字符串是安全的
    const s = String(o);
    if (noColor) return s;
    if (typeof o === 'number' || typeof o === 'boolean') return `\x1b[33m${s}\x1b[0m`; // yellow
    if (typeof o === 'string') return o.includes('\x1b[') ? o : `\x1b[36m${o}\x1b[0m`; // cyan, skip if already colored
    return s;
  }

  // 对象和数组都需要格式化
  try {
    const value = toPlain(o);
    return plain ? JSON5.stringify(value) : inspect(value);
  } catch {
    return plain ? inspect(o, { breakLength: Infinity, compact: true, depth: 5, colors: false }) : inspect(o);
  }
}

const MAX_TO_PLAIN_DEPTH = 15;

/**
 * 将 Class 实例或复杂对象安全转换为 plain object，去除函数属性；若遇循环引用则交由 inspect 处理
 */
export function toPlain(
  obj: unknown,
  depth = 0,
  activeStack = new Set<unknown>(),
  memo = new Map<unknown, unknown>(),
): unknown {
  if (obj === null || typeof obj !== 'object') return obj;
  if (obj instanceof Date || obj instanceof RegExp) return obj;

  if (depth >= MAX_TO_PLAIN_DEPTH) {
    return Array.isArray(obj) || obj instanceof Set ? '[Array]' : '[Object]';
  }

  if (activeStack.has(obj)) {
    throw new Error('Circular structure detected');
  }

  if (memo.has(obj)) {
    return memo.get(obj);
  }

  activeStack.add(obj);
  try {
    if (Array.isArray(obj)) {
      const arr: unknown[] = [];
      memo.set(obj, arr);
      for (const item of obj) {
        arr.push(toPlain(item, depth + 1, activeStack, memo));
      }
      return arr;
    }

    if (obj instanceof Set) {
      const arr: unknown[] = [];
      memo.set(obj, arr);
      for (const item of obj) {
        arr.push(toPlain(item, depth + 1, activeStack, memo));
      }
      return arr;
    }

    if (obj instanceof Map) {
      const plainMap: Record<string, unknown> = {};
      memo.set(obj, plainMap);
      for (const [key, value] of obj.entries()) {
        plainMap[String(key)] = toPlain(value, depth + 1, activeStack, memo);
      }
      return plainMap;
    }

    const plain: Record<string, unknown> = {};
    memo.set(obj, plain);
    for (const [key, value] of Object.entries(obj)) {
      if (typeof value === 'function') continue;
      plain[key] = toPlain(value, depth + 1, activeStack, memo);
    }
    return plain;
  } finally {
    activeStack.delete(obj);
  }
}

export function inspect(o: unknown, options: util.InspectOptions = { colors: true, depth: 5 }): string {
  const isProd = process.env.NODE_ENV === 'production';
  // An explicit `colors: false` always wins; production and NO_COLOR never color.
  const colors = options.colors !== false && !isProd && !process.env.NO_COLOR;
  return isProd
    ? util.inspect(o, { breakLength: Infinity, ...options, colors })
    : util.inspect(o, { ...options, colors });
}
