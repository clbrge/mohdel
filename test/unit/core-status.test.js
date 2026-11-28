import { describe, test, expect } from 'vitest'
import {
  STATUS_COMPLETED,
  STATUS_TOOL_USE,
  STATUS_INCOMPLETE,
  STATUSES,
  WARNING_INSUFFICIENT_OUTPUT_BUDGET,
  WARNING_ABORTED,
  WARNING_INCONSISTENT_REPLY
} from '#core/status.js'

describe('core/status', () => {
  test('three canonical status values', () => {
    expect(STATUS_COMPLETED).toBe('completed')
    expect(STATUS_TOOL_USE).toBe('tool_use')
    expect(STATUS_INCOMPLETE).toBe('incomplete')
    expect(Object.isFrozen(STATUSES)).toBe(true)
  })

  test('warning constants', () => {
    expect(WARNING_INSUFFICIENT_OUTPUT_BUDGET).toBe('insufficientOutputBudget')
    expect(WARNING_ABORTED).toBe('aborted')
    expect(WARNING_INCONSISTENT_REPLY).toBe('inconsistentReply')
  })
})
