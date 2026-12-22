import { expect, it } from 'vitest'
import { en, zh } from '../src/machine-card-locales.ts'

it('keeps the same values to fill in for every Machine card text in both languages', () => {
  const holes = (texts: Record<string, string>) => Object.fromEntries(Object.entries(texts)
    .map(([key, value]) => [key, [...value.matchAll(/\{\w+\}/gu)].map(match => match[0]).sort()]))
  expect(holes(zh)).toEqual(holes(en))
  expect(Object.values(zh).every(value => value.trim() !== '')).toBe(true)
})
