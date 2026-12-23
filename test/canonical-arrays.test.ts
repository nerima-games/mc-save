import { describe, expect, it } from '@effect/vitest'
import { Effect, Result } from 'effect'
import { canonicalize } from '../src/domain/integrity-canonical'

const canonical = (value: unknown) => Result.getOrThrow(canonicalize(value))

describe('canonicalize arrays', () => {
  it.effect('writes numbers as JSON does, beside every other element kind', () => Effect.sync(() => {
    const value = [0, -0, 1.5, -7, 1e21, 1e-7, 'a', true, null, [2, 3], { b: 1, a: [4] }, new Uint8Array([5, 6])]

    expect(canonical(value)).toStrictEqual({
      text: '[0,0,1.5,-7,1e+21,1e-7,"a",true,null,[2,3],{"a":[4],"b":1},{"0":5,"1":6}]',
      containsInvalidNumber: false,
    })
  }))

  it.effect('flags a non-finite number at any depth', () => Effect.sync(() => {
    for (const value of [[1, Number.NaN], [[Number.POSITIVE_INFINITY], 1], [{ a: Number.NEGATIVE_INFINITY }]]) {
      expect(canonical(value).containsInvalidNumber).toBe(true)
    }
    expect(canonical([1, Number.NaN]).text).toBe('[1,null]')
  }))

  it.effect('rejects holes, extra properties and unsupported elements', () => Effect.sync(() => {
    const sparse = [1, 2, 3]
    delete sparse[1]
    const extra = Object.assign([1], { name: 'x' })

    for (const value of [sparse, extra, [1, undefined], [1, 2n]]) {
      expect(Result.isFailure(canonicalize(value))).toBe(true)
    }
  }))
})
