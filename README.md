# Reconnect logic for AI agents: demo
 
Your agent streams a long reply to the browser. Then the user refreshes the page, loses signal on a train, or your agent process restarts mid-reply. When they come back, the reply is frozen, missing, or starts again from scratch.
 
This demo breaks a streaming AI agent in each of those three ways. It shows what Ably AI Transport recovers, and which code you still write yourself. It uses a deterministic fake model, so it costs nothing to run and produces the same reply on every run.
 
## What you can do with it
 
| Failure | How you trigger it | What the demo shows |
| --- | --- | --- |
| Page refresh | Press "Refresh the page" or reload the tab | The client renders from the app's store, then rewinds the channel to the newest stored serial and picks up the in-flight reply |
| Short connection drop | Set the network to Offline in DevTools for under 2 minutes | Ably's Pub/Sub SDK reconnects and delivers the missed LLM tokens in order, with no app code |
| Long drop or mobile background | Press "Send the app to the background", wait, then press it again | The button closes the connection, then reconnects and calls the client's recovery recipe directly. It tests the recovery code, not the `resumed=false` listener |
| Agent crash | Press "Crash the agent" | The agent leaves presence after about 15 seconds, restarts, and finishes the reply in the same Ably message |
 
## Prerequisites
 
- Node.js 22.12 or later. Vite, which builds the browser client, needs 22.12.
- An Ably account and an API key with publish, subscribe, presence, history, and message update capabilities. Your app's root key has all of them. The free plan is enough.
- A browser with developer tools, to simulate a dropped connection.
- Git, to clone the repo.
 
### The mutable messages channel rule
 
AI Transport appends each reply's LLM tokens to a single Ably message, which only works on channels with the [mutable messages rule](https://ably.com/docs/ai-transport/setup/channel-rules). If you chose AI Transport as the use case when you created your Ably app, Ably added a rule named `ai`. In this demo's test run, that rule didn't cover the demo's channels, which are named `ai:` followed by an ID. Appends failed with error 93002 until an `ai:*` rule was added.
 
In your app's settings, add a rule with `ai:*` as the match expression. Check "Message annotations, updates, appends, and deletes", which also turns on "Persist all messages". With the Ably CLI, this command creates the same rule:
 
```sh
ably apps rules create "ai:*" --mutable-messages
```
 
Messages on channels that match the rule are persisted, and persisted messages are billed.
 
## Setup
 
Clone the repo and install the pinned dependencies:
 
```sh
git clone https://github.com/Techtacles/ai-agent-reconnect.git
cd ai-agent-reconnect
npm install
```
 
Copy the sample environment file and add your API key:
 
```sh
cp .env.example .env
```
 
```sh
# .env
ABLY_API_KEY=your-app-id.your-key-id:your-key-secret
```
 
Never commit `.env`. It is listed in `.gitignore`.
 
## Run it
 
```sh
npm start
```
 
This builds the browser client, then starts the agent under a supervisor that restarts it after a crash. When the server is ready, the terminal prints:
 
```text
[server] http://localhost:3000
```
 
Open http://localhost:3000 and send any prompt. The fake model ignores the prompt and streams a scripted reply of 200 words. A reply took about 100 seconds in test runs: about 40 seconds of model delay, plus a network round trip for each checkpointed token. Break the stream while it is still arriving, and watch the log panel on the right. It records every connection and channel state change, including the `resumed` flag that tells you whether Ably kept message continuity.
 
To start a fresh conversation, press "Start a new conversation". To clear every stored conversation, stop the app and delete the `data` folder.
 
### Settings
 
All settings live in `.env`. Only the API key is required.
 
| Variable | Default | What it controls |
| --- | --- | --- |
| `ABLY_API_KEY` | none | Your Ably API key |
| `PORT` | `3000` | The port the app listens on |
| `TOKEN_DELAY_MS` | `200` | The pause between LLM tokens. The network adds a round trip per token on top |
| `RESTART_DELAY_MS` | `20000` | How long the supervisor waits before restarting a crashed agent. Keep it above 15 seconds to see the agent leave presence |
 
## How it works
 
| Part | File | What it does |
| --- | --- | --- |
| Fake model | `shared/fake-model.ts` | Yields a fixed reply one word at a time, starting from any token index |
| Agent | `server/agent.ts` | Writes LLM tokens to the channel through an AI Transport event writer, and checkpoints after each one |
| Store | `server/store.ts` | The app's conversation record: messages, their serials, and turn checkpoints, in `data/db.json` |
| Backend | `server/main.ts` | Token auth, `GET /api/conversation`, `POST /api/chat`, and `POST /api/crash` |
| Supervisor | `server/supervisor.ts` | Restarts the agent after a crash |
| Client | `client/main.ts` | Renders from the store, rewinds the channel, tracks agent presence, and runs the recovery recipe |
 
The agent runs outside the HTTP request that starts each turn, so a page reload cannot cancel the reply. Ably is not the conversation store. The agent writes finished messages to `data/db.json`, and Ably carries the reply while it streams.
 
Each turn's agent enters presence as `agent:<requestId>` and refreshes an `updatedAt` time every 5 seconds. The client uses presence to show whether the agent is still running.
 
## Versions
 
Pinned exactly in `package.json`. Versions and Ably docs checked on December 9, 2026.
 
| Package | Version | Where it runs |
| --- | --- | --- |
| `@ably/ai-transport` | 1.2.0 | Agent and browser |
| `@ably/pubsub-server` | 3.3.0 | Agent |
| `@ably/pubsub-device` | 3.3.0 | Browser |
| `ai` | 7.1.1 | Types only. The Vercel codec carries the AI SDK's `UIMessageChunk` |
| `vite` | 7.3.8 | Builds the browser client |
| `tsx` | 4.23.15 | Runs the TypeScript server |
 
The demo does not use the legacy `ably` 2.x package. AI Transport moved to the Pub/Sub v3 packages in 0.11.0, so code written for `ably` will not match.
 
## Tests
 
```sh
npm test
```
 
The tests run the agent and the client's decoding path against an in-memory channel that mimics how Ably delivers streamed messages. They need no API key, and they check three things:
 
- A live client receives the whole reply, and the store records it.
- A client that rewinds mid-reply gets the text so far in one delta, then the rest.
- A restarted agent finishes the reply in the same Ably message, with no lost or repeated words.
 
These tests check the demo's own logic. They do not replace a run against Ably.
 
To type-check the whole project, run `npm run typecheck`.
 
## Troubleshooting
 
| Symptom | Likely cause | Fix |
| --- | --- | --- |
| The app exits with `ABLY_API_KEY is not set` | No `.env` file, or an empty key | Copy `.env.example` to `.env` and add your key |
| The reply never appears, and the agent logs error `93002` | The mutable messages rule is missing | Add the rule on `ai:*`, as described under Prerequisites |
| The reply shows its first word, then ends with an error, and the agent logs error `40160` | The API key lacks the message update capability | Add the message update capability to your key, or use the root key |
| The agent logs error `40012`, "invalid clientId" | The agent's Ably client was given a fixed `clientId`, so it can't enter presence as `agent:<requestId>` | Create the agent's client from the API key with no `clientId`, as `server/main.ts` does |
| `npm start` fails on an unknown flag, or while building the client | Node.js is older than 22.12 | Upgrade Node.js to 22.12 or later |
| The reply stays "streaming" after a crash | The supervisor is still waiting to restart the agent | Wait for `RESTART_DELAY_MS` to pass |
 
## Limits
 
- The fake model can restart from any token, which stands in for a durable log of model output. A live model call cannot resume mid-generation, so with a real model the restarted agent would start the turn again.
- The agent records its checkpoint after each token reaches the channel. A crash between those two steps repeats one token on restart.
- Waiting for each token to reach the channel before the next one adds a round trip per token. The demo does this so a crash resumes at an exact word. A production agent can checkpoint about once a second instead, and a restart then repeats at most a second of output.
- Rewind delivers at most 1,000 messages after the serial, and only as far back as channel retention.
- Ably does not document what happens when a browser puts a tab to sleep, and the demo did not test a suspended tab. Watch for `resumed=false` when its channel reattaches.
- The demo is for local use only. The crash button stops the whole server, and every browser gets a token for all `ai:` channels.
- The browser chooses its own `clientId` when it asks for a token. A real app takes it from the user's session, and scopes each token to that user's conversations.
- One turn runs at a time per conversation.
 
## Run results
 
Offline tests, December 9, 2026: 3 of 3 passed on Node.js 22.23.5.
 
Live run against Ably, December 9, 2026: all four failures recovered as described.

| Failure | Result |
| --- | --- |
| Page refresh | The reloaded page showed the text so far and the reply carried on. The agent ran once and the model was not called again |
| Short drop, offline for about 33 seconds | Ably's Pub/Sub SDK retried while offline and reconnected with `resumed=true`. The missed words arrived at once, and no recovery code ran |
| App sent to the background for about 35 seconds | The client ran its recovery code on return and logged `recovered` about 240ms after reconnecting. No text appeared twice |
| Agent crash | The agent left presence 15 seconds after the crash. The restarted agent resumed at token 55 and finished the same message, with no words lost or repeated |
 
## License
 
Apache-2.0.
