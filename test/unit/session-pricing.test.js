import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { computeCost, costFor, setPricing } from '../../js/session/adapters/_pricing.js'
import { loadCatalog, getSpec, setCatalog } from '../../js/session/adapters/_catalog.js'

describe('computeCost', () => {
  test('returns 0 when spec is undefined', () => {
    expect(computeCost(undefined, { inputTokens: 100, outputTokens: 200 })).toBe(0)
  })

  test('returns 0 when spec lacks pricing fields', () => {
    expect(computeCost({ creator: 'anthropic' }, { inputTokens: 100, outputTokens: 200 })).toBe(0)
  })

  test('computes from inputPrice + outputPrice in spec', () => {
    const spec = { inputPrice: 3, outputPrice: 15 }
    expect(computeCost(spec, { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(18)
  })

  test('sub-million token counts scale down', () => {
    const spec = { inputPrice: 1, outputPrice: 5 }
    expect(computeCost(spec, { inputTokens: 1000, outputTokens: 500 })).toBeCloseTo(0.0035, 6)
  })

  test('thinkingTokens default to outputPrice rate', () => {
    const spec = { inputPrice: 1, outputPrice: 5 }
    expect(computeCost(spec, { inputTokens: 0, outputTokens: 0, thinkingTokens: 1_000_000 })).toBe(5)
  })

  test('explicit thinkingPrice overrides outputPrice for thinking tokens', () => {
    const spec = { inputPrice: 1, outputPrice: 5, thinkingPrice: 10 }
    expect(computeCost(spec, { inputTokens: 0, outputTokens: 0, thinkingTokens: 1_000_000 })).toBe(10)
  })

  test('missing usage fields default to 0', () => {
    expect(computeCost({ inputPrice: 1, outputPrice: 5 }, {})).toBe(0)
  })

  // Cache-token pricing: reads at cacheReadPrice, writes split into 5m
  // (cacheWritePrice) and 1h (cacheWrite1hPrice) tiers. Both fall back
  // gracefully so adding the 1h fields never regresses single-tier specs.
  describe('cache pricing', () => {
    test('cache read bills at cacheReadPrice', () => {
      const spec = { inputPrice: 5, outputPrice: 25, cacheReadPrice: 0.5 }
      expect(computeCost(spec, { cacheReadInputTokens: 1_000_000 })).toBe(0.5)
    })

    test('cache read falls back to inputPrice when cacheReadPrice absent', () => {
      const spec = { inputPrice: 5, outputPrice: 25 }
      expect(computeCost(spec, { cacheReadInputTokens: 1_000_000 })).toBe(5)
    })

    test('5m write bills at cacheWritePrice', () => {
      const spec = { inputPrice: 5, outputPrice: 25, cacheWritePrice: 6.25 }
      expect(computeCost(spec, { cacheWriteInputTokens: 1_000_000 })).toBe(6.25)
    })

    test('1h portion bills at cacheWrite1hPrice', () => {
      const spec = { inputPrice: 5, outputPrice: 25, cacheWritePrice: 6.25, cacheWrite1hPrice: 10 }
      expect(computeCost(spec, { cacheWriteInputTokens: 1_000_000, cacheWrite1hInputTokens: 1_000_000 })).toBe(10)
    })

    test('mixed 5m + 1h write prices each tier on its split', () => {
      const spec = { inputPrice: 5, outputPrice: 25, cacheWritePrice: 6.25, cacheWrite1hPrice: 10 }
      // 350k @ 6.25 + 250k @ 10 = 2.1875 + 2.5
      expect(computeCost(spec, { cacheWriteInputTokens: 600_000, cacheWrite1hInputTokens: 250_000 })).toBeCloseTo(4.6875, 6)
    })

    test('1h portion falls back to cacheWritePrice when cacheWrite1hPrice absent (no regression)', () => {
      const spec = { inputPrice: 5, outputPrice: 25, cacheWritePrice: 6.25 }
      expect(computeCost(spec, { cacheWriteInputTokens: 1_000_000, cacheWrite1hInputTokens: 1_000_000 })).toBe(6.25)
    })
  })

  describe('tier chosen from the whole prompt', () => {
    const haiku = {
      inputPrice: { default: 0.1, '>100000': 0.5 },
      outputPrice: { default: 0.5, '>100000': 2.5 },
      cacheWritePrice: { default: 0.125, '>100000': 0.625 },
      cacheWrite1hPrice: { default: 0.2, '>100000': 1 },
      cacheReadPrice: { default: 0.01, '>100000': 0.05 }
    }
    const astra = {
      inputPrice: { default: 8, '>272000': 16 },
      cacheReadPrice: { default: 0.4, '>272000': 0.8 },
      cacheWritePrice: { default: 10, '>272000': 20 },
      outputPrice: { default: 40, '>272000': 60 }
    }

    test('cache reads push the prompt over the threshold', () => {
      const cost = computeCost(haiku, { inputTokens: 30_000, cacheReadInputTokens: 90_000, outputTokens: 1000 })
      expect(cost).toBeCloseTo(0.022, 10)
    })

    test('cache writes push the prompt over the threshold', () => {
      const cost = computeCost(haiku, {
        inputTokens: 30_000, cacheWriteInputTokens: 80_000, cacheWrite1hInputTokens: 20_000, outputTokens: 1000
      })
      expect(cost).toBeCloseTo(0.075, 10)
    })

    test('a prompt of exactly the threshold stays low, one more token goes high', () => {
      const usage = { cacheWriteInputTokens: 30_000, cacheWrite1hInputTokens: 30_000, cacheReadInputTokens: 30_000 }
      expect(computeCost(haiku, { ...usage, inputTokens: 40_000 })).toBeCloseTo(0.0103, 10)
      expect(computeCost(haiku, { ...usage, inputTokens: 40_001 })).toBeCloseTo(0.0515005, 10)
    })

    test('output and thinking tokens are not part of the prompt', () => {
      const cost = computeCost(haiku, { inputTokens: 100_000, outputTokens: 30_000, thinkingTokens: 20_000 })
      expect(cost).toBeCloseTo(0.035, 10)
    })

    test('a Haiku 5.5 call that writes the cache', () => {
      const cost = computeCost(haiku, { inputTokens: 49_023, cacheWriteInputTokens: 105_019, outputTokens: 4 })
      expect(cost).toBeCloseTo(0.090158375, 10)
    })

    test('an OpenAI prompt over 272,000 with cache reads', () => {
      const cost = computeCost(astra, { inputTokens: 72_001, cacheReadInputTokens: 200_000, outputTokens: 1000 })
      expect(cost).toBeCloseTo(1.372016, 10)
    })

    test('flat prices are unchanged by cached tokens', () => {
      const spec = { inputPrice: 5, outputPrice: 25, cacheWritePrice: 6.25, cacheReadPrice: 0.5 }
      const cost = computeCost(spec, {
        inputTokens: 30_000, cacheWriteInputTokens: 300_000, cacheReadInputTokens: 900_000, outputTokens: 1000
      })
      expect(cost).toBeCloseTo(2.5, 10)
    })
  })

  // Tiered pricing (OpenAI gpt-5.4, xAI grok-4-1-fast, etc.) expresses
  // prices as `{">THRESHOLD": rate, "default": rate}` where the active
  // rate depends on the prompt's token count.
  describe('tiered pricing', () => {
    test('below threshold uses default rate', () => {
      const spec = {
        inputPrice: { '>272000': 5, default: 2.5 },
        outputPrice: { '>272000': 22.5, default: 15 }
      }
      const cost = computeCost(spec, { inputTokens: 100_000, outputTokens: 1000 })
      // 100k * 2.5 + 1k * 15 → 0.265
      expect(cost).toBeCloseTo(0.265, 6)
    })

    test('above threshold uses surcharge rate', () => {
      const spec = {
        inputPrice: { '>272000': 5, default: 2.5 },
        outputPrice: { '>272000': 22.5, default: 15 }
      }
      const cost = computeCost(spec, { inputTokens: 500_000, outputTokens: 1000 })
      // 500k * 5 + 1k * 22.5 → 2.5225
      expect(cost).toBeCloseTo(2.5225, 6)
    })

    test('at-threshold stays on default (strictly >)', () => {
      const spec = { inputPrice: { '>100': 10, default: 1 }, outputPrice: 0 }
      expect(computeCost(spec, { inputTokens: 100, outputTokens: 0 })).toBeCloseTo(0.0001, 8)
      expect(computeCost(spec, { inputTokens: 101, outputTokens: 0 })).toBeCloseTo(0.00101, 8)
    })

    test('multi-tier picks highest threshold that inputTokens exceeds', () => {
      const spec = {
        inputPrice: { '>100000': 2, '>500000': 4, default: 1 },
        outputPrice: 0
      }
      expect(computeCost(spec, { inputTokens: 50_000, outputTokens: 0 })).toBeCloseTo(0.05, 6)
      expect(computeCost(spec, { inputTokens: 200_000, outputTokens: 0 })).toBeCloseTo(0.4, 6)
      expect(computeCost(spec, { inputTokens: 600_000, outputTokens: 0 })).toBeCloseTo(2.4, 6)
    })

    test('mixed shape: scalar input, tiered output', () => {
      const spec = {
        inputPrice: 1,
        outputPrice: { '>100000': 20, default: 10 }
      }
      expect(computeCost(spec, { inputTokens: 50_000, outputTokens: 1000 }))
        .toBeCloseTo(0.06, 6) // 50k*1 + 1k*10 → 0.06
      expect(computeCost(spec, { inputTokens: 200_000, outputTokens: 1000 }))
        .toBeCloseTo(0.22, 6) // 200k*1 + 1k*20 → 0.22
    })

    test('thinkingPrice falls back to (resolved) outputPrice', () => {
      const spec = {
        inputPrice: 0,
        outputPrice: { '>272000': 22.5, default: 15 }
      }
      // thinking tokens billed at outputPrice's active tier
      expect(computeCost(spec, { inputTokens: 0, outputTokens: 0, thinkingTokens: 1_000_000 }))
        .toBe(15)
      expect(computeCost(spec, { inputTokens: 500_000, outputTokens: 0, thinkingTokens: 1_000_000 }))
        .toBe(22.5)
    })

    test('explicit tiered thinkingPrice wins over outputPrice', () => {
      const spec = {
        inputPrice: 0,
        outputPrice: 15,
        thinkingPrice: { '>100000': 30, default: 20 }
      }
      expect(computeCost(spec, { inputTokens: 50_000, outputTokens: 0, thinkingTokens: 1_000_000 }))
        .toBe(20)
      expect(computeCost(spec, { inputTokens: 200_000, outputTokens: 0, thinkingTokens: 1_000_000 }))
        .toBe(30)
    })

    test('malformed tiered map without numeric default returns 0', () => {
      const spec = { inputPrice: { '>100': 'bogus' }, outputPrice: 5 }
      expect(computeCost(spec, { inputTokens: 1000, outputTokens: 100 })).toBe(0)
    })

    test('tier keys that are not ">N" are ignored', () => {
      const spec = {
        inputPrice: { foo: 99, '>100': 2, default: 1 },
        outputPrice: 0
      }
      expect(computeCost(spec, { inputTokens: 50, outputTokens: 0 })).toBeCloseTo(0.00005, 8)
      expect(computeCost(spec, { inputTokens: 500, outputTokens: 0 })).toBeCloseTo(0.001, 8)
    })

    test('full-spec shape: scalar sdk/model fields alongside tiered prices', () => {
      // Catalog entries frequently carry non-pricing fields
      // (`sdk`, `model`, `provider`, `thinkingEffortLevels`, ...).
      // `computeCost` reads only the three price fields and ignores
      // the rest.
      const spec = {
        sdk: 'openai',
        model: 'some-model',
        inputPrice: { '>272000': 5, default: 2.5 },
        outputPrice: { '>272000': 22.5, default: 15 }
      }
      const cost = computeCost(spec, {
        inputTokens: 10_000, outputTokens: 500, thinkingTokens: 200
      })
      // 10000*2.5 + 500*15 + 200*15 → 0.03550  (input below threshold)
      expect(cost).toBeCloseTo(0.0355, 6)
    })
  })
})

describe('loadCatalog from curated.json', () => {
  let tmpDir, tmpFile

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mohdel-catalog-'))
    tmpFile = path.join(tmpDir, 'curated.json')
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  test('reads full curated entries (spec includes pricing + thinking metadata)', () => {
    fs.writeFileSync(tmpFile, JSON.stringify({
      'anthropic/claude-haiku-4-5': { inputPrice: 1, outputPrice: 5, model: 'claude-haiku-4-5' },
      'anthropic/claude-opus-4-5': {
        inputPrice: 15,
        outputPrice: 75,
        thinkingPrice: 75,
        thinkingEffortLevels: { low: 8192, medium: 16384, high: 32768 },
        defaultThinkingEffort: 'medium',
        outputTokenLimit: 64000
      }
    }))

    const catalog = loadCatalog(tmpFile)
    expect(catalog['anthropic/claude-haiku-4-5'].inputPrice).toBe(1)
    expect(catalog['anthropic/claude-opus-4-5'].thinkingEffortLevels.medium).toBe(16384)
    expect(catalog['anthropic/claude-opus-4-5'].defaultThinkingEffort).toBe('medium')
  })

  test('returns {} for a missing file', () => {
    expect(loadCatalog(path.join(tmpDir, 'nope.json'))).toEqual({})
  })

  test('returns {} for a non-object file', () => {
    fs.writeFileSync(tmpFile, JSON.stringify(['array']))
    expect(loadCatalog(tmpFile)).toEqual({})
  })

  test('throws naming the file when it exists but does not parse', () => {
    fs.writeFileSync(tmpFile, 'not json')
    expect(() => loadCatalog(tmpFile)).toThrow(/is not valid JSON/)
    expect(() => loadCatalog(tmpFile)).toThrow(tmpFile)
  })
})

describe('setCatalog / getSpec / setPricing / costFor', () => {
  beforeEach(() => {
    setCatalog({})
  })

  afterEach(() => setCatalog({}))

  test('setCatalog + getSpec round-trip', () => {
    setCatalog({
      'test/model': {
        inputPrice: 2,
        outputPrice: 10,
        thinkingEffortLevels: { low: 1024 },
        defaultThinkingEffort: 'low'
      }
    })
    const spec = getSpec('test/model')
    expect(spec.inputPrice).toBe(2)
    expect(spec.thinkingEffortLevels.low).toBe(1024)
  })

  test('getSpec returns undefined for unknown model', () => {
    expect(getSpec('unknown/model')).toBeUndefined()
  })

  test('setPricing wrapper still works (back-compat)', () => {
    setPricing({ 'test/model': { input: 2, output: 10 } })
    const cost = costFor({ model: 'test/model' }, { inputTokens: 1000, outputTokens: 500 })
    expect(cost).toBeCloseTo(0.007, 6)
  })

  test('costFor returns 0 for unknown model', () => {
    expect(costFor({ model: 'unknown' }, { inputTokens: 100, outputTokens: 200 })).toBe(0)
  })

  // Regression for the model-id unification: when the mohdel
  // catalog id ("anthropic/claude-haiku-4-5") differs from the SDK
  // wire string stored in spec.model ("claude-haiku-4-5-20251001"),
  // costFor must look up by the catalog key (the id), not by
  // provider/spec.model. A prior bug conflated the two and produced
  // cost=0 silently for every versioned Anthropic model.
  test('costFor resolves pricing via the catalog key even when spec.model is a versioned wire string', () => {
    setCatalog({
      'anthropic/claude-haiku-4-5': {
        provider: 'anthropic',
        model: 'claude-haiku-4-5-20251001',
        inputPrice: 1,
        outputPrice: 5
      }
    })
    const cost = costFor({ model: 'anthropic/claude-haiku-4-5' }, { inputTokens: 1_000_000, outputTokens: 100_000 })
    expect(cost).toBeCloseTo(1.5, 6)
    expect(costFor({ model: 'anthropic/claude-haiku-4-5-20251001' }, { inputTokens: 1_000_000, outputTokens: 100_000 })).toBe(0)
  })
})
