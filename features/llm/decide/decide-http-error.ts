import type { DecisionModelKey, DecisionProvider } from './decide.types';

/**
 * Leaf HTTP transport error for Decision API adapters (`TypeSafe`, `Google`, `OpenAI`, `OpenRouter`).
 * Kept in a runtime-dependency-free leaf module so `error-diagnostics.ts` can extract
 * allowlisted metadata without creating a circular dependency with `decide.errors.ts`.
 */
export class DecideHttpError extends Error {
  constructor(
    public readonly provider: DecisionProvider,
    public readonly modelKey: DecisionModelKey,
    public readonly status: number,
    public readonly body: unknown,
    message: string,
  ) {
    super(message);
    this.name = 'DecideHttpError';
  }
}
