import { describe, expect, it } from 'vitest'
import { allowedOrderStatuses } from '../src/pages/Admin'

describe('admin order status choices', () => {
  it('only offers valid forward transitions and terminal-state idempotency', () => {
    expect(allowedOrderStatuses('Processing')).toEqual(['Processing', 'Shipped', 'Cancelled'])
    expect(allowedOrderStatuses('Shipped')).toEqual(['Shipped', 'Delivered'])
    expect(allowedOrderStatuses('Delivered')).toEqual(['Delivered'])
    expect(allowedOrderStatuses('Cancelled')).toEqual(['Cancelled'])
  })
})
