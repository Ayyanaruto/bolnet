# Phase 0 — data source verification

Verified against live calls on **2026-11-28**. Nothing here is guessed; every field
name and behaviour below was read off a real response. Re-verify before changing the
data layer.

## Resource

- Endpoint: `https://api.data.gov.in/resource/{DATAGOV_RESOURCE_ID}`
- `DATAGOV_RESOURCE_ID` = `9ef84268-d588-465a-a308-a864a43d0070` — **active and returning data**
- Title: *Current Daily Price of Various Commodities from Various Markets (Mandi)*
- Publisher: Ministry of Agriculture and Farmers Welfare → `sourceName: "data.gov.in (Agmarknet)"`
- Query params: `api-key`, `format=json`, `limit`, `offset`, `filters[<field>]`
- Response envelope: `{ status, total, count, limit, offset, records[] }`

## Record shape (real response, unmodified)

```json
{
  "state": "Andhra Pradesh",
  "district": "Prakasam",
  "market": "Santhamaguluru APMC",
  "commodity": "Paddy(Fine/Superfine/Grade A)",
  "variety": "B P T",
  "grade": "FAQ",
  "arrival_date": "28/11/2026",
  "min_price": 2800,
  "max_price": 2880,
  "modal_price": 2850
}
```

Mapping to `PriceRecord`: snake_case → camelCase, and `arrival_date` is **`DD/MM/YYYY`**,
which must be parsed to ISO `YYYY-MM-DD`.

## Behaviours the data layer must handle

1. **Single-day snapshot, no history.** All 10,054 records carry today's `arrival_date`.
   The resource is overwritten daily (`updated_date` was 07:00 IST today). History only
   exists if *we* accumulate it — which is exactly what `PriceStore` is for.
2. **Date filters are silently ignored.** `filters[arrival_date]=27/11/2026` returned
   `total=10054` — the *unfiltered* total, not an error and not an empty set. Keyword
   filters (`state`, `market`, `commodity`) *do* apply (a nonsense market gives
   `total=0`). Therefore: **never trust a filter to have been applied** — validate that
   returned rows actually match the requested market/commodity before serving them.
3. **Market names are dirty.** Trailing spaces and inconsistent `APMC` placement:
   `'APMC Shrirampur '`, `'APMC  Chimur'`, `'Pune(Moshi) '`, `'Santhamaguluru APMC'`.
   Trim, collapse whitespace, and strip/ignore the `APMC` token when fuzzy matching.
4. **Prices are not reliably ₹/quintal.** ~10 in 5,000 rows are implausible:
   Potato at `0.12`, Green Chilli at `0.01`, Onion at `15`. These are upstream errors.
   Speaking them to a farmer would be actively harmful, so rows failing a plausibility
   check are skipped and counted, never spoken.
5. **Numeric types vary** — `modal_price` arrives as both `int` and `float`. Coerce.
6. **Commodity names are verbose** — e.g. `Paddy(Fine/Superfine/Grade A)`. The synonym
   dictionary maps to these exact canonical strings.
7. **Coverage is thin and skewed.** Today: 24 states, ~1,360 distinct markets, but
   Tamil Nadu alone was 3,418 of 5,000 sampled rows while **Maharashtra had 141 total**.

## Open blocker: the demo script's mandis are not in live data

`Lasalgaon` and `Pimpalgaon` — the two mandis the Round 2 conversation script is built
around — appear **nowhere** in the full 10,054-record dataset, and Nashik district is
absent entirely. They are real, major onion mandis; they simply did not report to this
resource today. A single daily snapshot also cannot satisfy the seed requirement of
"all Maharashtra markets, 30+ crops", because one day never contains them all.

Resolution needs a historical bulk export (data.gov.in bulk download / AIKosh / NDAP)
placed in `data/raw/`, from which `scripts/build-seed.ts` builds `data/seed.json`.

## Not used, deliberately

Official API only. No scraping, no headless browsers, no CAPTCHA circumvention, no
unofficial third-party price APIs — per the hackathon's "official data only" rule.
