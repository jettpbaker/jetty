import { describe, expect, test } from 'bun:test'

import { codexUsageWindows } from './provider-usage'

// 10:00 in Australia/Brisbane (UTC+10) on 11 December 2026.
const resetsAt = Date.parse('2026-12-11T00:00:00.000Z') / 1000

function monthMinutes(seconds: number) {
  const end = seconds * 1000
  const start = new Date(end)
  start.setUTCMonth(start.getUTCMonth() - 1)
  return (end - start.getTime()) / 60_000
}

const individualLimit = {
  limit: '5000',
  used: '2885',
  remainingPercent: 42,
  resetsAt,
}

describe('codexUsageWindows', () => {
  test('reads the shared monthly allowance when primary and secondary are empty', () => {
    expect(
      codexUsageWindows({
        rateLimits: {
          primary: null,
          secondary: {},
          individualLimit,
        },
      })
    ).toEqual([
      {
        id: 'codex-shared-monthly',
        label: 'Monthly',
        pct: 58,
        minutes: monthMinutes(resetsAt),
        resetsAt: resetsAt * 1000,
      },
    ])
  })

  test('skips unlimited individualLimit caps', () => {
    expect(
      codexUsageWindows({
        rateLimits: {
          primary: null,
          secondary: null,
          individualLimit: { limit: 'unlimited', used: '0', remainingPercent: 100, resetsAt },
        },
      })
    ).toEqual([])
  })

  test('keeps primary and secondary windows and shows the shared monthly limit once', () => {
    const windows = codexUsageWindows({
      rateLimits: { primary: null, secondary: null, individualLimit },
      rateLimitsByLimitId: {
        codex: {
          limitId: 'codex',
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt },
          secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt },
          individualLimit,
        },
        other: {
          limitId: 'other',
          limitName: 'Other',
          primary: { usedPercent: 5, windowDurationMins: 300, resetsAt },
          individualLimit,
        },
      },
    })
    expect(windows.map((window) => [window.id, window.label, window.pct, window.resetsAt])).toEqual(
      [
        ['codex-primary', '5-hour', 10, resetsAt * 1000],
        ['codex-secondary', 'Weekly', 20, resetsAt * 1000],
        ['other-primary', '5-hour · Other', 5, resetsAt * 1000],
        ['codex-shared-monthly', 'Monthly', 58, resetsAt * 1000],
      ]
    )
  })
})
