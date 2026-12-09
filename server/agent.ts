// The agent: runs one turn, writing the fake model's tokens onto the
// conversation's Ably channel through AI Transport's Vercel adapter.
// It runs outside the HTTP request that started it, so a page reload cannot
// abort it, and it checkpoints after every token so a restarted process can
// carry the turn on in the same Ably message.

import type { ChannelWriter } from '@ably/ai-transport';
import { vercelAdapter } from '@ably/ai-transport/vercel';
import { FULL_REPLY, fakeModel } from '../shared/fake-model.js';
import type { InFlightTurn, Store } from './store.js';

const HEARTBEAT_MS = 5_000;

/** What the agent needs from a channel. An Ably RealtimeChannel satisfies it. */
export interface AgentChannel extends ChannelWriter {
  presence: {
    enterClient(clientId: string, data?: unknown): Promise<void>;
    updateClient(clientId: string, data?: unknown): Promise<void>;
    leaveClient(clientId: string, data?: unknown): Promise<void>;
  };
}

export async function runTurn(channel: AgentChannel, store: Store, channelName: string, turn: InFlightTurn) {
  const { requestId, replyId } = turn;
  const textId = `text-${requestId}`;
  // Every message of the reply carries the requestId, so clients can tell turns apart.
  const adapter = vercelAdapter(channel, { headers: { requestId } });

  // One presence member per turn. The updatedAt heartbeat lets a client spot
  // an agent that hangs while its connection stays open.
  const agentId = `agent:${requestId}`;
  const presenceData = (status: string) => ({ status, updatedAt: Date.now() });
  await channel.presence.enterClient(agentId, presenceData('streaming')).catch((error) => console.error('[agent] presence enter failed', error));;
  const heartbeat = setInterval(() => {
    channel.presence.updateClient(agentId, presenceData('streaming')).catch(() => { });
  }, HEARTBEAT_MS);
  heartbeat.unref(); // never keep the process alive on its own

  // A resumed turn adopts the open text stream, so new tokens append to the
  // message the crashed process opened instead of starting a new one.
  const resuming = turn.started;
  const writer = resuming ? adapter.adoptWriter(turn.handoff) : adapter.newWriter();
  console.log(`[agent] ${resuming ? 'resuming' : 'starting'} ${requestId} at token ${turn.nextToken}`);

  try {
    if (!resuming) {
      writer.write({ type: 'start', messageId: replyId });
      writer.write({ type: 'text-start', id: textId });
    }
    for await (const token of fakeModel(resuming ? turn.nextToken : 0, Number(process.env.TOKEN_DELAY_MS ?? 200))) {
      writer.write({ type: 'text-delta', id: textId, delta: token.text });
      // Wait until the token is on the channel, then record how far we got.
      // A crash between these two lines replays one token on restart.
      const { handoff } = await writer.flush();
      store.checkpoint(channelName, { ...turn, started: true, nextToken: token.index + 1, handoff });
    }
    writer.write({ type: 'text-end', id: textId });
    writer.write({ type: 'finish' });
    const { serial } = await writer.close();
    store.finishTurn(channelName, { id: replyId, role: 'assistant', text: FULL_REPLY, serial: serial ?? '' });
    console.log(`[agent] finished ${requestId}`);
  } catch (error) {
    // A failed writer publishes no end event, so publish one or every client stays "streaming".
    console.error(`[agent] turn ${requestId} failed`, error);
    writer.abort();
    await adapter
      .send({ type: 'error', errorText: 'The agent failed while writing this reply.' })
      .catch((sendError) => console.error('[agent] error publish failed', sendError));
    store.finishTurn(channelName, undefined);
  } finally {
    clearInterval(heartbeat);
    await channel.presence.leaveClient(agentId).catch(() => { });
  }
}
