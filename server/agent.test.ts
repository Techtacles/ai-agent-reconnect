// Offline tests of the agent and the client decoding path, against an
// in-memory channel that mimics how Ably delivers a streamed message: a create,
// live appends carrying only their fragment, and, after a rewind, one update
// carrying the full content so far. This checks the demo's own logic. It is
// not a substitute for running the demo against Ably.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InboundMessage, Message } from '@ably/pubsub-server';
import { vercelDecoder } from '@ably/ai-transport/vercel';
import { FULL_REPLY, TOKENS } from '../shared/fake-model.js';
import { runTurn, type AgentChannel } from './agent.js';
import { Store, type InFlightTurn } from './store.js';

process.env.TOKEN_DELAY_MS = '0';

class MemoryChannel {
  private counter = 0;
  readonly log: InboundMessage[] = []; // every delivery, in order
  readonly messages = new Map<string, InboundMessage>(); // current state by serial
  private listeners = new Set<(m: InboundMessage) => void>();
  hangAfterAppends = Infinity; // simulate a crash: appends past this count never resolve

  private next = () => String(++this.counter).padStart(8, '0');
  private deliver(m: InboundMessage) {
    this.log.push(m);
    for (const l of this.listeners) l(structuredClone(m));
  }
  subscribe(l: (m: InboundMessage) => void) {
    this.listeners.add(l);
  }

  /** What a channel attached with rewind=serial delivers first: every message after it, streams whole. */
  rewindFrom(serial: string): InboundMessage[] {
    return [...this.messages.values()]
      .filter((m) => m.serial! > serial)
      .map((m) => (m.action === 'message.create' ? m : { ...m, action: 'message.update' as const }));
  }

  /** A view of this channel for one agent process. */
  view(): AgentChannel {
    let appends = 0;
    return {
      publish: async (message: Message) => {
        const serial = this.next();
        const stored = { ...message, serial, action: 'message.create', version: { serial } } as InboundMessage;
        this.messages.set(serial, stored);
        this.deliver(stored);
        return { serials: [serial] };
      },
      appendMessage: async (message: Message) => {
        if (++appends > this.hangAfterAppends) return new Promise(() => {}); // the process "died"
        const target = this.messages.get(message.serial!)!;
        const version = { serial: this.next() };
        const extras = message.extras ?? target.extras;
        this.messages.set(target.serial!, { ...target, data: `${target.data ?? ''}${message.data ?? ''}`, extras, version });
        this.deliver({ ...target, data: message.data, extras, action: 'message.append', version });
        return { versionSerial: version.serial };
      },
      updateMessage: async (message: Message) => {
        const target = this.messages.get(message.serial!)!;
        const version = { serial: this.next() };
        const updated = { ...target, ...message, serial: target.serial, action: 'message.update', version } as InboundMessage;
        this.messages.set(target.serial!, updated);
        this.deliver(updated);
        return { versionSerial: version.serial };
      },
      getMessage: async (serial: string) => structuredClone(this.messages.get(serial)!),
      presence: { enterClient: async () => {}, updateClient: async () => {}, leaveClient: async () => {} },
    };
  }
}

/** A client that folds decoded events into reply text, as client/main.ts does. */
function textClient() {
  const decoder = vercelDecoder();
  const state = { text: '', ended: '' };
  decoder.onEvent(({ event }) => {
    if (event?.type === 'text-delta') state.text += event.delta;
    if (event?.type === 'finish' || event?.type === 'abort' || event?.type === 'error') state.ended = event.type;
  });
  return { decoder, state };
}

const newStore = () => new Store(join(mkdtempSync(join(tmpdir(), 'demo-')), 'db.json'));
const newTurn = (): InFlightTurn => ({ requestId: 'r1', replyId: 'reply-r1', started: false, nextToken: 0, handoff: { streams: [] } });
const until = async (check: () => boolean) => {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
};

test('a live client receives the whole reply and the store records it', async () => {
  const channel = new MemoryChannel();
  const { decoder, state } = textClient();
  channel.subscribe(decoder.receive);
  const store = newStore();
  store.addUserMessage('ai:t', { id: 'r1', role: 'user', text: 'hi', serial: '00000000' }, newTurn());

  await runTurn(channel.view(), store, 'ai:t', newTurn());

  assert.equal(state.text, FULL_REPLY);
  assert.equal(state.ended, 'finish');
  const saved = store.get('ai:t');
  assert.equal(saved.inFlight, undefined);
  assert.equal(saved.messages.at(-1)?.text, FULL_REPLY);
  assert.equal(saved.lastSerial, channel.log.at(-1)?.serial); // the finish message's serial
});

test('refresh: a new client rewinds mid-reply and gets the text so far in one delta, then the rest', async () => {
  const channel = new MemoryChannel();
  const store = newStore();
  const turn = newTurn();
  const running = runTurn(channel.view(), store, 'ai:t', turn);
  await until(() => (store.get('ai:t').inFlight?.nextToken ?? 0) >= 40);

  // The reloaded page: a fresh decoder, rewound to before the reply (here, the start).
  const { decoder, state } = textClient();
  const deltas: number[] = [];
  decoder.onEvent(({ event }) => event?.type === 'text-delta' && deltas.push(event.delta.length));
  for (const m of channel.rewindFrom('00000000')) decoder.receive(structuredClone(m));
  const firstDelta = deltas[0];
  channel.subscribe(decoder.receive);
  await running;

  assert.ok(firstDelta > TOKENS[0].length, 'first delta after rewind should hold many tokens');
  assert.equal(state.text, FULL_REPLY);
  assert.equal(state.ended, 'finish');
});

test('agent restart: a new process adopts the open stream and finishes it in the same message', async () => {
  const channel = new MemoryChannel();
  const { decoder, state } = textClient();
  channel.subscribe(decoder.receive);
  const store = newStore();
  store.addUserMessage('ai:t', { id: 'r1', role: 'user', text: 'hi', serial: '00000000' }, newTurn());

  channel.hangAfterAppends = 30; // the first process stops mid-reply and never returns
  void runTurn(channel.view(), store, 'ai:t', newTurn());
  await until(() => (store.get('ai:t').inFlight?.nextToken ?? 0) >= 30);
  await new Promise((r) => setTimeout(r, 50));
  const checkpoint = store.get('ai:t').inFlight!;
  assert.equal(state.ended, '', 'no end event while the agent is down');

  channel.hangAfterAppends = Infinity;
  await runTurn(channel.view(), store, 'ai:t', checkpoint); // the restarted process

  assert.equal(state.text, FULL_REPLY, 'no lost or repeated tokens');
  assert.equal(state.ended, 'finish');
  const streams = [...channel.messages.values()].filter((m) => typeof m.data === 'string' && m.data.length > 0);
  assert.equal(streams.length, 1, 'the reply text lives in one Ably message');
});
