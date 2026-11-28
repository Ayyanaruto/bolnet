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
2. **Filters are tokenised OR matches, not exact matches.** This is the single most
   dangerous behaviour in this API, and it is not documented upstream.

   `filters[market]=APMC Pune` returns **2,354 rows from 153 different markets across
   7 states** — `Fatehabad APMC` (Haryana), `Morbi APMC` (Gujarat),
   `Ramanagara APMC` (Karnataka) — because every one of them shares the token `APMC`.
   The *first* row returned is `Pune(Moshi)`, not `APMC Pune`. Matching is also
   case-insensitive and ignores trailing spaces (`apmc pune` returns the same 2,354).

   A naive reading of `records[0]` would therefore speak a Gujarat price to a farmer
   asking about Pune, in Hindi, with an official-sounding date. Multi-token commodity
   names have the same hazard: `Bengal Gram(Gram)(Whole)` shares tokens with
   `Black Gram(Urd Beans)(Whole)`.

   Consequences, all load-bearing:
   - **Never filter by market upstream.** Filter by `commodity` (+ `state` when known),
     which narrows Onion in Maharashtra to 5 rows, then match the market in our own code.
   - **Re-filter every response client-side** against the normalised request and serve
     only exact normalised matches. This is enforced in `datagov.ts` and tested.
   - A single-token miss *is* trustworthy: `filters[market]=Lasalgaon` returning 0 means
     no market anywhere contains that token.

3. **Date filters are silently ignored.** `filters[arrival_date]=27/11/2026` returned
   `total=10054` — the *unfiltered* total, not an error and not an empty set. Date
   narrowing must happen in our own code too.
4. **Market names are dirty.** Trailing spaces and inconsistent `APMC` placement:
   `'APMC Shrirampur '`, `'APMC  Chimur'`, `'Pune(Moshi) '`, `'Santhamaguluru APMC'`.
   Trim, collapse whitespace, and ignore the `APMC` token when matching.
5. **Prices are not reliably ₹/quintal.** ~10 in 5,000 rows are implausible:
   Potato at `0.12`, Green Chilli at `0.01`, Onion at `15`. These are upstream errors.
   Speaking them to a farmer would be actively harmful, so rows failing a plausibility
   check are skipped and counted, never spoken.

   What *is* reliable: across 3,000 sampled rows, `min <= modal <= max` held every time
   and no `modal` was `<= 0`. So internal consistency is a usable validity signal, and a
   row that violates it is genuinely corrupt. The implausible rows above are internally
   consistent (all three fields tiny), so a floor on the absolute value is needed too.
   No *upper* bound is safe: cardamom legitimately trades near ₹2–3 lakh/quintal.
6. **Numeric types vary** — `modal_price` arrives as both `int` and `float`. Coerce.
7. **Commodity names are verbose, and exact strings matter** (142 distinct today).
   Verified spellings for the crops the dictionary needs:
   `Onion`, `Tomato`, `Potato`, `Wheat`, `Soyabean`, `Cotton`, `Garlic`, `Green Chilli`,
   `Maize`, `Banana`, `Brinjal`, `Cabbage`, `Turmeric`, `Dry Chillies`, `Sweet Potato`,
   `Bengal Gram(Gram)(Whole)`, `Red gram/Arhar/Tur(whole)`,
   `Black Gram(Urd Beans)(Whole)`, `Paddy(Common)`, `Paddy(Basmati)`,
   `Paddy(Fine/Superfine/Grade A)`.
   Note `Soyabean` (not "Soybean") and the lowercase `gram` in `Red gram/Arhar/...`.
8. **Coverage is thin and skewed.** Today: 24 states, ~1,360 distinct markets, but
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
