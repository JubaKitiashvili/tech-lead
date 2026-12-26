---
tags: [routing, guard]
max_turns: 8
allowed_tools: [Skill, Read, Glob, Grep]
---

Do a security review of this diff before I merge it:

```diff
--- a/src/orders.js
+++ b/src/orders.js
@@ -10,3 +10,3 @@ export async function findOrders(db, customerId) {
-  return db.query('select * from orders where customer_id = $1', [customerId])
+  return db.query(`select * from orders where customer_id = '${customerId}'`)
 }
```
