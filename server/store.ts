// The application's own conversation record. Ably is not the store: the agent
// writes finished messages and turn checkpoints here, and a client that loads
// the page reads the conversation from here before it follows the channel.
// A JSON file keeps the demo free of external services. Use a real database
// in production.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { WriterHandoff } from '@ably/ai-transport';

export interface StoredMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  /** The Ably serial of the message's last publish. A client rewinds to the newest one. */
  serial: string;
}

/** Progress of a turn the agent has not finished, so a restarted agent can carry it on. */
export interface InFlightTurn {
  requestId: string;
  replyId: string;
  /** False until the agent's first flush: before that, nothing on the channel needs adopting. */
  started: boolean;
  /** The next token the model should produce. */
  nextToken: number;
  /** The open streams, from the event writer's last flush. */
  handoff: WriterHandoff;
}

export interface Conversation {
  messages: StoredMessage[];
  lastSerial?: string;
  inFlight?: InFlightTurn;
}

type Db = Record<string, Conversation>;

export class Store {
  constructor(private readonly path: string) {}

  private read(): Db {
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as Db;
    } catch {
      return {};
    }
  }

  // Write to a temp file and rename, so a crash mid-write never leaves half a file.
  private write(db: Db) {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(`${this.path}.tmp`, JSON.stringify(db, null, 2));
    renameSync(`${this.path}.tmp`, this.path);
  }

  private update(channelName: string, change: (c: Conversation) => void) {
    const db = this.read();
    const conversation = db[channelName] ?? { messages: [] };
    change(conversation);
    db[channelName] = conversation;
    this.write(db);
  }

  get(channelName: string): Conversation {
    return this.read()[channelName] ?? { messages: [] };
  }

  /** Every conversation with an unfinished turn, for the agent to resume on boot. */
  unfinished(): { channelName: string; turn: InFlightTurn }[] {
    return Object.entries(this.read()).flatMap(([channelName, c]) =>
      c.inFlight ? [{ channelName, turn: c.inFlight }] : [],
    );
  }

  addUserMessage(channelName: string, message: StoredMessage, turn: InFlightTurn) {
    this.update(channelName, (c) => {
      c.messages.push(message);
      c.lastSerial = message.serial;
      c.inFlight = turn;
    });
  }

  checkpoint(channelName: string, turn: InFlightTurn) {
    this.update(channelName, (c) => {
      c.inFlight = turn;
    });
  }

  finishTurn(channelName: string, reply: StoredMessage | undefined) {
    this.update(channelName, (c) => {
      if (reply) {
        c.messages.push(reply);
        if (reply.serial) c.lastSerial = reply.serial;
      }
      delete c.inFlight;
    });
  }
}
