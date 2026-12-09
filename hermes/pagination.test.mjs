import test from 'node:test'
import assert from 'node:assert/strict'
import { paginate } from './pagination.mjs'

test('single-page entries use all rows without reserving a footer', () => {
  assert.deepEqual(paginate(8, 8), { size: 8, pages: 1, page: 0, offset: 0 })
  assert.equal(paginate(0, 8, 4).pages, 1)
  assert.equal(paginate(0, 8, 4).page, 0)
})

test('multiple pages reserve a footer and reach every entry exactly once', () => {
  const seen = []
  const first = paginate(25, 8)
  assert.equal(first.size, 7)
  for (let page = 0; page < first.pages; page++) {
    const p = paginate(25, 8, page)
    assert(p.size + 1 <= 8)
    for (let i = p.offset; i < Math.min(25, p.offset + p.size); i++) seen.push(i)
  }
  assert.deepEqual(seen, Array.from({ length: 25 }, (_, i) => i))
})

test('folding, refreshing or resizing clamps a stale page', () => {
  assert.equal(paginate(30, 8, 4).page, 4)
  assert.equal(paginate(9, 8, 4).page, 1)
  assert.equal(paginate(30, 40, 4).page, 0)
  assert.equal(paginate(9, 8, -1).page, 0)
})
