// The browser client. It renders the conversation from the app's own store,
// then follows the Ably channel from the newest stored serial, so a refresh or
// a long disconnect lands back on the in-flight reply without a new model call.

import { createClient, type ChannelStateChange, type PresenceMessage } from '@ably/pubsub-device';
import { vercelAdapter, vercelDecoder } from '@ably/ai-transport/vercel';

type Decoder = ReturnType<typeof vercelDecoder>;
interface Row { key: string; role: 'user' | 'assistant'; text: string; status: string }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const logEl = $<HTMLPreElement>('log');
function log(line: string) {
  const entry = `${new Date().toISOString().slice(11, 23)} ${line}`;
  console.log(entry);
  logEl.textContent += `${entry}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

// A stable identity and conversation per browser, so a refresh rejoins the same channel.
const clientId = localStorage.clientId ??= `user-${crypto.randomUUID().slice(0, 8)}`;
const channelName = localStorage.channelName ??= `ai:demo-${crypto.randomUUID().slice(0, 8)}`;

const client = createClient({ authUrl: '/api/token', authParams: { clientId }, clientId });
client.connection.on((change) => {
  log(`connection ${change.previous} -> ${change.current}${change.reason ? ` (${change.reason.code})` : ''}`);
  $('status').textContent = `Connection: ${change.current}`;
});

// ---- Rendering -----------------------------------------------------------

const rows: Row[] = [];
const seenSerials = new Set<string>(); // drop replayed duplicates by serial
let reply: Row | undefined; // the reply being streamed
let recovering = false;

function render() {
  $('messages').innerHTML = '';
  for (const row of rows) {
    const div = document.createElement('div');
    div.className = `msg ${row.role}`;
    div.textContent = row.text;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = `${row.role} · ${row.status}`;
    div.append(meta);
    $('messages').append(div);
  }
  $('messages').scrollTop = $('messages').scrollHeight;
}

async function loadConversation(): Promise<string | undefined> {
  const res = await fetch(`/api/conversation?channel=${encodeURIComponent(channelName)}`);
  const { messages, lastSerial } = (await res.json()) as {
    messages: { id: string; role: 'user' | 'assistant'; text: string; serial: string }[];
    lastSerial?: string;
  };
  rows.length = 0;
  reply = undefined;
  for (const m of messages) {
    rows.push({ key: m.id, role: m.role, text: m.text, status: 'from store' });
    seenSerials.add(m.serial);
  }
  render();
  log(`loaded ${messages.length} stored messages, rewind from ${lastSerial ?? '(start)'}`);
  return lastSerial;
}

// ---- Channel -------------------------------------------------------------

function newDecoder(): Decoder {
  const decoder = vercelDecoder();
  decoder.onEvent(({ event, message }) => {
    if (!event) return;
    if (message.serial && seenSerials.has(message.serial)) return;
    switch (event.type) {
      case 'user-message': {
        if (message.serial) seenSerials.add(message.serial);
        const text = event.message.parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
        rows.push({ key: event.message.id, role: 'user', text, status: 'live' });
        break;
      }
      case 'start':
        reply = { key: event.messageId ?? message.serial ?? '', role: 'assistant', text: '', status: 'streaming' };
        rows.push(reply);
        break;
      case 'text-delta':
        // After a rewind, the first delta carries all the text so far.
        if (reply) reply.text += event.delta;
        break;
      case 'finish':
      case 'abort':
      case 'error':
        if (reply) reply.status = event.type === 'error' ? `error: ${event.errorText}` : event.type;
        log(`reply ended with ${event.type}`);
        reply = undefined;
        break;
    }
    render();
  });
  decoder.onError((error) => log(`decode error ${error.code}: ${error.message}`));
  return decoder;
}

const lastSerial = await loadConversation();
// Rewind applies on attach, so set it on the first channels.get.
const channel = client.channels.get(channelName, lastSerial ? { params: { rewind: lastSerial } } : undefined);
let decoder = newDecoder();

// Log every channel state change, with the resumed flag that signals lost continuity.
channel.on((change) => log(`channel ${change.current}${change.current === change.previous ? ' (update)' : ''} resumed=${change.resumed}`));

// Subscribe before anything else attaches the channel, so rewound messages reach the decoder.
await channel.subscribe(decoder.receive);
watchContinuity();

// ---- Recovery ------------------------------------------------------------

function onStateChange(change: ChannelStateChange) {
  if (change.current === 'failed' || !change.resumed) void recover(`channel ${change.current}, resumed=${change.resumed}`);
}
// Add the listener after the first attach: that attach also reports resumed=false.
function watchContinuity() {
  channel.on(['attached', 'update', 'failed'], onStateChange);
}

// The recovery recipe from the AI Transport docs: reload the record, rewind to it, resubscribe.
async function recover(reason: string) {
  if (recovering) return;
  recovering = true;
  log(`recovering: ${reason}`);
  try {
    channel.off(onStateChange);
    channel.unsubscribe(decoder.receive);
    await channel.detach().catch(() => {}); // a failed channel can refuse to detach
    const serial = await loadConversation();
    if (serial) await channel.setOptions({ params: { rewind: serial } });
    decoder = newDecoder(); // a fresh decoder: the old one holds stream state from before the gap
    await channel.subscribe(decoder.receive);
    watchContinuity();
    await showAgents();
    log('recovered');
  } catch (error) {
    log(`recovery failed, will retry on the next state change: ${String(error)}`);
    watchContinuity();
  } finally {
    recovering = false;
  }
}

// ---- Agent presence ------------------------------------------------------

function showAgent(member: PresenceMessage) {
  if (!member.clientId?.startsWith('agent:')) return;
  const gone = member.action === 'leave' || member.action === 'absent';
  $('agent').textContent = gone ? 'Agent: left presence (crashed or finished)' : `Agent: ${member.data?.status}`;
  log(`presence ${member.action} ${member.clientId}`);
}
async function showAgents() {
  const members = await channel.presence.get();
  const agent = members.find((m) => m.clientId?.startsWith('agent:'));
  if (agent) showAgent(agent);
  else $('agent').textContent = 'Agent: not present';
}
await channel.presence.subscribe(showAgent);
await showAgents();

// ---- Controls ------------------------------------------------------------

$<HTMLFormElement>('prompt').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>('text');
  const text = input.value.trim() || 'Tell me something long.';
  input.value = '';
  const message = { id: crypto.randomUUID(), role: 'user' as const, parts: [{ type: 'text' as const, text }] };
  // Publish the user's turn on the channel, then wake the agent through the app's own API.
  const { serial } = await vercelAdapter(channel).send({ type: 'user-message', message }, { headers: { requestId: message.id } });
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ channelName, message: { id: message.id, text }, serial }),
  });
  log(`POST /api/chat -> ${res.status}`);
});

$('refresh').addEventListener('click', () => location.reload());

// Mobile pattern from the docs: close the connection when backgrounded, connect and recover on return.
const backgroundButton = $<HTMLButtonElement>('background');
backgroundButton.addEventListener('click', async () => {
  if (client.connection.state !== 'closed') {
    client.connection.close();
    backgroundButton.textContent = '2b. Bring the app back to the foreground';
    return;
  }
  client.connection.connect();
  await client.connection.once('connected');
  backgroundButton.textContent = '2b. Send the app to the background';
  await recover('returned to foreground');
});

$('crash').addEventListener('click', async () => {
  await fetch('/api/crash', { method: 'POST' });
  log('agent crash requested');
});

$('reset').addEventListener('click', () => {
  delete localStorage.channelName;
  location.reload();
});

document.addEventListener('visibilitychange', () => {
  log(`tab ${document.visibilityState}, connection ${client.connection.state}, channel ${channel.state}`);
});
