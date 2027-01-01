import { googleOptions, googleServiceTierOptions } from './index';

import { describe, expect, it } from 'bun:test';

describe('Google provider options', () => {
  it('builds the service tier fragment', () => {
    expect(googleServiceTierOptions('flex')).toEqual({ google: { serviceTier: 'flex' } });
  });

  it('keeps thinking and service tier side by side', () => {
    expect(googleOptions({ thinkingLevel: 'low', serviceTier: 'priority' })).toEqual({
      google: { thinkingConfig: { thinkingLevel: 'low' }, serviceTier: 'priority' },
    });
  });
});
