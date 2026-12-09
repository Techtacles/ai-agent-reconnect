# Reconnect logic for AI agents: demo

Your agent streams a long reply. The user refreshes the page, loses signal on a train, or your agent process restarts mid-reply. When they come back, the reply is frozen, missing, or starts again from scratch.

This demo breaks a streaming AI agent in each of those three ways and shows what Ably AI Transport recovers, and what code you still write yourself. It uses a deterministic fake model, so it costs nothing to run and produces the same reply on every run.

## Requirements

- Node.js 22.9 or later. AI Transport needs Node 22, and the start script uses `--env-file-if-exists`.
- An Ably account and an API key with publish, subscribe, presence, and history capabilities.
- The `mutableMessages` channel rule on the `ai:*` namespace. AI Transport appends LLM tokens to one Ably message, and without the rule the first append fails with error `93002`. Turn it on in your app's settings under rules, or with the Ably CLI:

  ```sh
  ably apps rules create "ai:*" --mutable-messages
  ```

## Setup

```sh
npm install
cp .env.example .env   # then set ABLY_API_KEY
npm start              # builds the client and starts the agent under a supervisor
```

Open http://localhost:3000, send any prompt, and break things while the reply streams. It takes about 40 seconds at the default `TOKEN_DELAY_MS=200`.

## Versions

Pinned exactly in `package.json`. Checked on the npm registry on December 9, 2026.

| Package | Version | Role |
| --- | --- | --- |
| `@ably/ai-transport` | 1.2.0 | Adapter (agent) and decoder (client) |
| `@ably/pubsub-server` | 3.3.0 | Agent's realtime client |
| `@ably/pubsub-device` | 3.3.0 | Browser's realtime client |
| `ai` | 7.1.1 | Types only: the Vercel codec carries the AI SDK's `UIMessageChunk` |

The demo does not use the legacy `ably` 2.x package. Code from posts written for it will not match.

## How the demo is put together

| Part | File | What it does |
| --- | --- | --- |
| Fake model | `shared/fake-model.ts` | Yields a fixed reply one word at a time, from any token index |
| Agent | `server/agent.ts` | Writes the tokens to the channel through an event writer, checkpointing after each one |
| Store | `server/store.ts` | The app's conversation record: messages, their serials, and turn checkpoints, in `data/db.json` |
| Backend | `server/main.ts` | Token auth, `GET /api/conversation`, `POST /api/chat`, and `POST /api/crash` |
| Supervisor | `server/supervisor.ts` | Restarts the agent 20 seconds after a crash |
| Client | `client/main.ts` | Renders from the store, rewinds the channel to the newest stored serial, and runs the recovery recipe |

The agent runs outside the HTTP request that starts it, so a page reload cannot abort it. Ably is not the store: the agent writes finished messages to `data/db.json`, and Ably carries the active reply.

## Triggering each failure

| Failure | How to trigger it | What to look for in the log panel |
| --- | --- | --- |
| Page refresh | Button 1, or reload the tab | `loaded N stored messages, rewind from …`, then the reply continues |
| Short connection drop | DevTools, Network, Offline, for under 2 minutes | `connection connected -> disconnected`, then `disconnected -> connected`, missed words arrive, and no `recovering` line |
| Long drop or mobile background | Button 2b, wait, press it again | `recovering: returned to foreground`, then `recovered` |
| Agent crash | Button 3 | `presence leave agent:…` after about 15 seconds, then `presence enter` when the supervisor restarts it, and the reply carries on |

Tab sleep is not documented by Ably. A frozen tab (`chrome://discards`, Freeze) should behave like a drop of the same length. A discarded tab reloads, which is the refresh path.

## Tests

`npm test` runs the agent and the client's decoding path against an in-memory channel that mimics Ably's delivery of streamed messages. It checks that a live client gets the whole reply, that a client rewinding mid-reply gets the text so far and then the rest, and that a restarted agent finishes the reply in the same message with no lost or repeated words. These tests check the demo's own logic. They do not replace a run against Ably.

## Limits

- The fake model can restart from any token, which stands in for a durable log of model output. A live model call cannot resume mid-generation, so with a real model the restarted agent would start the turn again.
- The agent records its checkpoint after each token reaches the channel. A crash between those two steps repeats one token on restart.
- Rewind delivers at most 1,000 messages after the serial, and only as far back as channel retention.
- The browser chooses its own `clientId` when it asks for a token. A real app takes it from the user's session.
- One turn runs at a time per conversation.

## Run results

Offline tests, December 9, 2026: 3 of 3 passed on Node 22.23.5.

Live run against Ably: not yet recorded. Fill in this section with the log output for each failure after running with a real key.
