# Phone channel

Bolnet answers a real phone number. Sarvam's Voice Agents platform hosts the
call — its own speech recognition, LLM and text-to-speech run the conversation
— and calls back into this app for the one thing it must not improvise: the
price.

```
caller ──dials──▶ Sarvam voice agent ──POST /api/tools/mandi-price─────▶ Bolnet
                        │             ──POST /api/tools/crops-at-mandi─▶
                        │             ──POST /api/tools/markets-for-crop▶
                        │                                               │
                        └────────── speaks `speak` verbatim ◀───────────┘
```

There are three tools because a caller arrives in three different states, and
collapsing them would make the agent guess which question was asked:

| The caller has | Tool | Answers |
|---|---|---|
| a crop and a mandi | `mandi_price` | the price |
| a mandi only | `crops_at_mandi` | what that mandi has |
| a crop, or only a region | `markets_for_crop` | which mandis have it, and for how much |

The last two were each added after a recorded call failed without them. Most
callers cannot name a mandi, so `mandi_price` alone leaves the commonest caller
with no way in.

Every one of them returns a finished Devanagari sentence in `speak`, and the
agent is instructed to say it exactly as given. That is what makes the phone and the web
agree word for word: both call the same resolver, the same data tiers and the
same answer builder. `src/server/tools/mandiPrice.test.ts` pins the two
together by comparing the strings.

## What is configured where

| Thing | Where it lives | Why |
|---|---|---|
| The spoken sentence | this repo | the agent must never invent a price |
| The conversation flow | `agent-prompt.md` | Sarvam runs it |
| Crop and mandi extraction | the agent's tool schema | the caller's own words are passed through untranslated |
| The number and routing | `deployment.json` | Sarvam telephony |
| The bearer token | Sarvam's secret store | never in this repo |

## Files

- `agent-config.json` — the committed agent: variables, language, voice,
  intro, silence nudges, voicemail, call goal, and the three API tool
  definitions. Secrets removed.
- `agent-prompt.md` — the agent's instructions, exactly as committed.
- `deployment.json` — which number reaches which agent version.

## Reproducing it

The agent was built through the Sarvam Voice Agents MCP
(`claude mcp add --transport http sarvam-voice-agents https://mcp.sarvam.ai/voice-agents`),
in the order its playbook requires: variables, then the tools, then the prompt
in stages, then voicemail, nudges and the call goal, then commit, then the
inbound deployment. Later edits went in as `prompt_edits` rather than as a
rewrite, so each change to a long prompt stayed reviewable on its own.

One step cannot be done over the API. Sarvam refuses to store a fixed
credential in a tool's headers — a deliberate and correct restriction — so the
bearer token is held as a workspace secret and attached to each tool in the
console. The MCP API will only attach a credential to a URL on its own
allow-list, which contained `mandi-price` and nothing else, so the two tools
added later had to be given theirs by hand. Until a tool has it, its endpoint
answers 401 — and the agent does not say the failure line, it improvises
around the gap, which on one call became "पुणे मंडी की list अभी नहीं मिल पाई"
while the data sat in the store. Check `auth` is present on all three before
trusting a call.

The inbound call-end webhook is the exception that stays unauthenticated:
Sarvam's webhook config takes a URL and metadata with no credential field, so
that one POST arrives without a bearer and the endpoint answers 401. It carries
only call length and outcome, and nothing on the call depends on it.

## The failure line

If the lookup fails or times out, the agent says:

> माफ़ कीजिए, अभी भाव नहीं मिल पाया। थोड़ी देर में फिर कोशिश कीजिए।

The tool's timeout is 8 seconds and the endpoint answers inside a 3 second
budget: cache and store first, and a live upstream call only when the remaining
budget could finish one.

That budget is a deadline now, not an estimate. It used to decide only whether
a live call was *started*, and then waited on it indefinitely — and the
upstream client retries three times behind its own 8 second timeout, so a 3
second budget could run for 25. Two calls in one recorded conversation took
9.1s and 16.9s, both on the caller's first question, and because Sarvam gives
up at 8 seconds the caller heard neither a price nor the failure line. They
heard nothing at all, twice, and said "हेलो?" into the silence. The fetch is
now abandoned at the deadline — left running, so it still warms the store for
the next caller — and the store answers immediately.

## Privacy

`/api/tools/call-end` accepts call length and outcome only. The caller's phone
number is never sent to this app, and the agent is instructed not to ask for,
record, or repeat back anything about the caller.
