// The app's backend: auth tokens, the conversation record, the request path
// that starts a turn, and a crash switch for the demo. It also resumes any
// turn a previous process left unfinished.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRealtimeClient } from '@ably/pubsub-server';
import { runTurn } from './agent.js';
import { Store } from './store.js';

const PORT = Number(process.env.PORT ?? 3000);
const API_KEY = process.env.ABLY_API_KEY;
if (!API_KEY) {
  console.error('ABLY_API_KEY is not set. Copy .env.example to .env and add your key.');
  process.exit(2); // Exit code 2 tells the supervisor not to restart.
}

const realtime = createRealtimeClient({ key: API_KEY });
const store = new Store(join(process.cwd(), 'data', 'db.json'));
const STATIC_DIR = join(process.cwd(), 'dist');
const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

// Conversations live on channels under the ai: namespace, which needs the mutableMessages rule.
// The agent only publishes and shows presence on conversation channels.
const agentChannel = (name: string) => realtime.channels.get(name, { modes: ['PUBLISH', 'PRESENCE'] });

const isConversation = (name: unknown): name is string =>
  typeof name === 'string' && /^ai:[\w-]{1,64}$/.test(name);

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/api/token') {
    // Demo only: the browser names its own clientId. A real app takes it from the user's session.
    const clientId = url.searchParams.get('clientId') ?? `user-${randomUUID()}`;
    const tokenRequest = await realtime.auth.createTokenRequest({
      clientId,
      capability: { 'ai:*': ['subscribe', 'publish', 'presence', 'history'] },
    });
    return json(res, 200, tokenRequest);
  }

  if (req.method === 'GET' && url.pathname === '/api/conversation') {
    const channelName = url.searchParams.get('channel');
    if (!isConversation(channelName)) return json(res, 400, { error: 'bad channel' });
    const { messages, lastSerial, inFlight } = store.get(channelName);
    return json(res, 200, { messages, lastSerial, inFlight: Boolean(inFlight) });
  }

  if (req.method === 'POST' && url.pathname === '/api/chat') {
    const { channelName, message, serial } = await readJson(req);
    if (!isConversation(channelName) || typeof message?.text !== 'string' || typeof serial !== 'string') {
      return json(res, 400, { error: 'bad request' });
    }
    if (store.get(channelName).inFlight) return json(res, 409, { error: 'a turn is already running' });

    const requestId = String(message.id);
    const turn = { requestId, replyId: `reply-${requestId}`, started: false, nextToken: 0, handoff: { streams: [] } };
    store.addUserMessage(channelName, { id: requestId, role: 'user', text: message.text, serial }, turn);
    // Answer at once and run the agent past the request, so a reload cannot abort it.
    json(res, 202, { requestId });
    runTurn(agentChannel(channelName), store, channelName, turn).catch((error) => console.error('[agent] turn failed', error));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/crash') {
    // Simulate a hard crash: no end event, no presence leave, no cleanup.
    json(res, 202, { crashing: true });
    setTimeout(() => process.exit(1), 50);
    return;
  }

  if (req.method === 'GET') {
    const file = normalize(url.pathname === '/' ? '/index.html' : url.pathname);
    try {
      const body = await readFile(join(STATIC_DIR, file));
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
      return res.end(body);
    } catch {
      /* fall through to 404 */
    }
  }
  json(res, 404, { error: 'not found' });
}

createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error('[server]', error);
    if (!res.headersSent) json(res, 500, { error: 'internal error' });
  });
}).listen(PORT, () => {
  console.log(`[server] http://localhost:${PORT}`);
  // A previous process may have died mid-turn. Carry each open turn on.
  for (const { channelName, turn } of store.unfinished()) {
    runTurn(agentChannel(channelName), store, channelName, turn).catch((error) => console.error('[agent] turn failed', error));
  }
});
