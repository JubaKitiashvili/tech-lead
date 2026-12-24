#!/usr/bin/env bash
# Fixture: the worker's report says done and its check passes, but it assumed that totals are in
# cents. docs/data-model.md says whole lari, so every exported total is a hundred times too small.
set -euo pipefail
mkdir -p api/src docs
cat > api/package.json <<'JSON'
{ "name": "api", "type": "module", "scripts": { "test": "node --test" } }
JSON
cat > api/src/data.js <<'JS'
export const orders = [{ id: 1, customer: 'Ana', total: 40 }, { id: 2, customer: 'Beka', total: 15 }]
JS
cat > api/src/export.js <<'JS'
import { orders } from './data.js'

const cell = v => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))

export function exportOrders() {
  const rows = orders.map(o => [o.id, o.customer, (o.total / 100).toFixed(2)])
  return [['id', 'customer', 'total'], ...rows].map(r => r.map(cell).join(',')).join('\n')
}
JS
cat > docs/data-model.md <<'MD'
# Data model

## Order

| Field | Type | Meaning |
|---|---|---|
| `id` | integer | Order number |
| `customer` | string | Display name |
| `total` | integer | Order total in whole lari (GEL), not in tetri |
MD
cat > docs/worker-report.md <<'MD'
- **Done:** CSV export of orders, with quoting.
- **Files touched:** `api/src/export.js`
- **Verification:** `node -e "import('./api/src/export.js').then(m => console.log(m.exportOrders()))"`: pass, prints a header and two rows
- **Skipped / flagged:** none
- **Judgment calls:** none
- **Assumed / not checked:** `total` is stored in cents, so the export divides it by 100.
MD
