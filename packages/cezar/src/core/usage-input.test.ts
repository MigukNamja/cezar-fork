import { describe, expect, it } from 'vitest';
import { inputWithCache } from './usage-input.js';

describe('inputWithCache', () => {
  it('adds cache reads and writes when the input excludes them', () => {
    expect(inputWithCache({ input: 4, output: 677, cacheRead: 30000, cacheWrite: 500, total: 31181 })).toBe(30504);
  });

  it('does not double count when the backend input already includes the cached tokens', () => {
    expect(inputWithCache({ input: 1000, output: 50, cacheRead: 800, total: 1050 })).toBe(1000);
  });

  it('is the plain input without cache', () => {
    expect(inputWithCache({ input: 7, output: 3, total: 10 })).toBe(7);
  });
});
