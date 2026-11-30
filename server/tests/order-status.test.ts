import { describe, expect, it } from 'vitest';
import { canTransitionOrderStatus } from '../src/app.js';

describe('order status transitions', () => {
  it.each([
    ['Processing', 'Shipped', true],
    ['Processing', 'Cancelled', true],
    ['Shipped', 'Delivered', true],
    ['Processing', 'Processing', true],
    ['Shipped', 'Cancelled', false],
    ['Delivered', 'Cancelled', false],
    ['Cancelled', 'Processing', false],
    ['unknown', 'Processing', false],
  ])('%s -> %s is permitted=%s', (current, next, allowed) => {
    expect(canTransitionOrderStatus(current, next)).toBe(allowed);
  });
});
