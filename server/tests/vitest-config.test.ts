import { describe, expect, it } from 'vitest';
import vitestConfig from '../vitest.config';

describe('backend Vitest scheduling', () => {
  it('runs test files sequentially because PostgreSQL integration suites share one test database', () => {
    expect(vitestConfig.test?.fileParallelism).toBe(false);
  });
});
