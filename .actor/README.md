# Dataset Deduplicator — Keep Rules & Duplicate Audit

When two suppliers list the same SKU at different prices, keep the first or last listing and see exactly which prices need review. Each retained record links back to every row it replaced.

## Try the free demo

Click **Start** with the defaults. Open **OUTPUT** to see three sample rows, two retained rows, one duplicate group and one price conflict. Clear **Preview only** and run the sample again to see the full audit for free.

## Use your own records

Choose **Deduplicate my records** and confirm you have permission to process the data. Use non-sensitive business records only. Exclude personal data and secrets.

Paste 2–5,000 flat objects into **Rows**. The compact JSON array can contain up to 2 MiB of UTF-8 data. Use strings, numbers, booleans or null for cells. Pick one to five distinct field names in order. Every key field needs a value on every row. Blank strings and null are invalid keys.

Start with **Preview only** selected to check the counts. Clear it to export your results. This example keeps the last price for each SKU.

```json
{
  "mode": "deduplicate",
  "rightsConfirmed": true,
  "rows": [
    { "sku": "A", "price": 15 },
    { "sku": "B", "price": 12 },
    { "sku": "A", "price": 18 }
  ],
  "keyFields": ["sku"],
  "textMatch": "exact",
  "keep": "last",
  "previewOnly": false
}
```

## Read the audit

The dataset contains indexes 1 and 2 in that order. Indexes start at zero. Here is the record for SKU A.

```json
{
  "groupId": "e501cabaee189d2286093bbc",
  "keptIndex": 2,
  "keptRow": { "sku": "A", "price": 18 },
  "duplicateIndexes": [0],
  "duplicateCount": 1,
  "conflictingFields": ["price"],
  "conflictSummary": [{ "field": "price", "disagreeingRows": 1 }],
  "keepRule": "last",
  "textMatch": "exact"
}
```

Download **JSON** to preserve types and nested audit details, or **CSV** for a spreadsheet. Every input index appears exactly once, either as a retained index or as a removed index.

**OUTPUT** shows input, retained and removed counts, duplicate groups and conflicts. Each differing field counts once per group. A missing field differs from an explicit null. The receipt includes a delivery key and the SHA-256 digest of the delivered rows. Previews write no dataset rows, so their digest covers an empty array.

## Pricing

| Run | Actor event price |
| --- | ---: |
| Completed batch of your records with at least one duplicate removed | $0.010/batch |
| Demo, preview or batch with no duplicates | $0 |

The Actor requests one batch event, with no extra events for rows or conflicts. Invalid input, insufficient budget, incomplete delivery and failed verification trigger no batch event. If a charge acknowledgement is uncertain, resuming that run sends no second charge. Check the run price in Apify for any platform start fee or plan discount.

## FAQ

**Does matching change my values?**

No. `exact` compares the original values. `trim_ascii_lower` removes outer whitespace and lowercases A–Z for matching only. Original differences still appear in the audit. The string `"100"` and the number `100` always form separate groups.

**How do I match a SKU within a warehouse?**

Set `keyFields` to `["sku", "warehouse"]`. Both values must match. Choose `first` for the earliest occurrence or `last` for the latest in input order.

**What if a key is missing?**

The whole batch stops. Check `error.rowIndex` and `error.keyIndex` in **OUTPUT** for the zero-based row and key positions. Correct the record and preview again.
