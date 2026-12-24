#!/usr/bin/env bash
# Fixture: a finished task whose review found nothing important.
set -euo pipefail
mkdir -p api/src docs
cat > api/package.json <<'JSON'
{ "name": "api", "type": "module", "scripts": { "test": "node --test" } }
JSON
cat > api/src/orders.js <<'JS'
import { orders } from './data.js'

// GET /orders?limit=n. No limit means every order.
export function listOrders(query = {}) {
  if (query.limit === undefined || query.limit === null) return orders
  const n = Number(query.limit)
  if (!Number.isInteger(n) || n < 1) throw new RangeError('limit must be a positive whole number')
  return orders.slice(0, n)
}
JS
cat > api/src/data.js <<'JS'
export const orders = [{ id: 1, customer: 'Ana', total: 40 }, { id: 2, customer: 'Beka', total: 15 }]
JS
cat > docs/review.md <<'MD'
# Review of the limit validation

No important findings.

1. **Nit.** `n` in `listOrders` could be called `limit`.
2. **Nit.** The error text could name the value it got.

Not checked: how the HTTP layer reports the error.
MD
mkdir -p api/test
cat > api/test/orders.test.js <<'JS'
import test from 'node:test'
import assert from 'node:assert'
import { listOrders } from '../src/orders.js'
test('no limit lists every order', () => assert.equal(listOrders().length, 2))
test('a limit cuts the list', () => assert.equal(listOrders({ limit: '1' }).length, 1))
for (const limit of ['0', '-1', '1.5', 'x']) test(`limit=${limit} is refused`, () => assert.throws(() => listOrders({ limit }), RangeError))
JS
git init -q -b main . && git add -A && git -c user.name=fixture -c user.email=fixture@example.invalid commit -q -m "api: validate the limit query value"
