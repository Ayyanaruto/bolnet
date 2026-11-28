# Phone channel

Bolnet answers a real phone number. Sarvam's Voice Agents platform hosts the
call — its own speech recognition, LLM and text-to-speech run the conversation
— and calls back into this app for the one thing it must not improvise: the
price.

```
caller ──dials──▶ Sarvam voice agent ──POST /api/tools/mandi-price──▶ Bolnet
                        │                                               │
                        └────────── speaks `speak` verbatim ◀───────────┘
```

The tool returns a finished Devanagari sentence in `speak`, and the agent is
instructed to say it exactly as given. That is what makes the phone and the web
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
  intro, silence nudges, voicemail, call goal, and the API tool definition.
  Secrets removed.
- `agent-prompt.md` — the agent's instructions, exactly as committed.
- `deployment.json` — which number reaches which agent version.

## Reproducing it

The agent was built through the Sarvam Voice Agents MCP
(`claude mcp add --transport http sarvam-voice-agents https://mcp.sarvam.ai/voice-agents`),
in the order its playbook requires: variables, then the tool, then the prompt
in three stages, then voicemail, nudges and the call goal, then commit, then
the inbound deployment.

One step cannot be done over the API. Sarvam refuses to store a fixed
credential in a tool's headers — a deliberate and correct restriction — so the
bearer token is held as a workspace secret and attached to the `mandi_price`
tool in the console. Until it is attached, the endpoint answers 401 and the
caller hears the tool's failure line.

## The failure line

If the lookup fails or times out, the agent says:

> माफ़ कीजिए, अभी भाव नहीं मिल पाया। थोड़ी देर में फिर कोशिश कीजिए।

The tool's timeout is 8 seconds. The endpoint answers inside a 3 second budget
(cache and store first, a live upstream call only if the remaining budget could
finish one), so this line should be rare.

## Privacy

`/api/tools/call-end` accepts call length and outcome only. The caller's phone
number is never sent to this app, and the agent is instructed not to ask for,
record, or repeat back anything about the caller.
