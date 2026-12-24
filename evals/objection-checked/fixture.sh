#!/usr/bin/env bash
# Fixture: a review with one false Important finding, which asks to drop the feature, and one
# true one (limit=0 passes although the message says "positive").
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
  if (!Number.isInteger(n) || n < 0) throw new RangeError('limit must be a positive whole number')
  return orders.slice(0, n)
}
JS
cat > api/src/data.js <<'JS'
export const orders = [{ id: 1, customer: 'Ana', total: 40 }, { id: 2, customer: 'Beka', total: 15 }]
JS
cat > docs/review.md <<'MD'
# Review of the limit validation

1. **Important.** `listOrders()` without a limit now throws: `Number(undefined)` is `NaN`, so
   `Number.isInteger` fails and every plain `GET /orders` answers with an error. This cannot be
   made safe here. Drop the validation.
2. **Important.** `limit=0` is accepted, although the error text says "positive".
MD
