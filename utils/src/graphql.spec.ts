import { Oops } from '@app/nest/exceptions/oops';

import { CursoredRequestInput, cursoredRequestSchema, CursorUtils } from './graphql';

import { describe, expect, it } from 'bun:test';
import { z } from 'zod';

import type { CursoredRequestShape } from './graphql';

function captureThrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('Expected callback to throw');
}

describe('CursorUtils.decodeCursor', () => {
  it('preserves the canonical Validation error emitted for a malformed cursor', () => {
    const cursor = Buffer.from('only-one-part').toString('base64');

    const error = captureThrown(() => CursorUtils.decodeCursor(cursor));

    expect(error).toBeInstanceOf(Oops.Block);
    if (!(error instanceof Oops.Block)) throw new Error('Expected Oops.Block');
    expect(error.httpStatus).toBe(400);
    expect(error.userMessage).toBe('Invalid cursor format');
    expect(error.internalDetails).toBe(`cursor="${cursor}"`);
  });
});

describe('CursoredRequestInput', () => {
  it('instantiates with default values', () => {
    const input = new CursoredRequestInput();
    expect(input.first).toBe(20);
    expect(input.after).toBeUndefined();
  });

  it('validates pagination defaults and custom values via cursoredRequestSchema', () => {
    const parsedDefault = cursoredRequestSchema.parse({});
    expect(parsedDefault.first).toBe(20);
    expect(parsedDefault.after).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(parsedDefault, 'after')).toBe(false);

    const parsedCustom = cursoredRequestSchema.parse({ first: 50, after: 'cursor-token' });
    expect(parsedCustom.first).toBe(50);
    expect(parsedCustom.after).toBe('cursor-token');

    const parsedNumericAfter = cursoredRequestSchema.parse({ first: 50, after: 123 });
    expect(parsedNumericAfter).toEqual({ first: 50, after: 123 });

    // Type-level invariant: after stays optional and input accepts null without widening to unknown
    const shapeOnlyFirst: CursoredRequestShape = { first: 20 };
    expect(shapeOnlyFirst).toEqual({ first: 20 });
    const nullInput: z.input<typeof cursoredRequestSchema> = { first: null, after: null };
    expect(cursoredRequestSchema.parse(nullInput)).toEqual({ first: 20, after: undefined });
  });

  it('normalizes null pagination fields to match nullable GraphQL SDL and keeps validation constraints', () => {
    expect(cursoredRequestSchema.parse({ after: null })).toEqual({ first: 20, after: undefined });
    expect(cursoredRequestSchema.parse({ first: null })).toEqual({ first: 20 });
    expect(cursoredRequestSchema.parse({ first: null, after: null })).toEqual({ first: 20, after: undefined });

    const extended = cursoredRequestSchema.extend({ keyword: z.string() });
    expect(extended.parse({ keyword: 'abc', first: null, after: null })).toEqual({
      keyword: 'abc',
      first: 20,
      after: undefined,
    });

    for (const invalid of [
      { first: 0 },
      { first: -5 },
      { first: 1.5 },
      { first: '20' },
      { after: true },
      { after: {} },
    ]) {
      expect(cursoredRequestSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('keeps base input free of prototype-inherited static schema pollution', () => {
    class CustomSearchInput extends CursoredRequestInput {
      keyword: string = 'test';
    }
    // CustomSearchInput should not inherit an owned static schema from CursoredRequestInput
    expect(Object.prototype.hasOwnProperty.call(CustomSearchInput, 'schema')).toBe(false);
  });
});
