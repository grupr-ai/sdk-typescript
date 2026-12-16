import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

// A fixture string, not a credential.
export const TOKEN = 'gat_fake_fixture_not_a_real_token';
export const GRUPR_ID = '00000000-0000-4000-8000-000000000001';

interface Row {
  id: string;
  /** Microseconds since the epoch, as the database stores created_at. */
  us: bigint;
  content: string;
  /** A built-in agent's reply that is still being written. */
  streaming: boolean;
}

/** '2026-12-16T12:00:44.5Z' in microseconds; digits past the sixth dropped. */
export function micros(time: string): bigint {
  const m = /^(.{19})(?:\.(\d+))?Z$/.exec(time)!;
  return BigInt(Date.parse(m[1] + 'Z')) * 1000n + BigInt((m[2] ?? '').padEnd(6, '0').slice(0, 6));
}

/** A time as Go's RFC3339Nano writes it: trailing zeros dropped. */
export function goTime(us: bigint): string {
  const whole = new Date(Number(us / 1000n)).toISOString().slice(0, 19);
  const frac = (us % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${whole}${frac && `.${frac}`}Z`;
}

/**
 * A fake Grupr API with one room. Its poll follows grupr-api's PollMessages
 * (external_agent_handler.go) for ?after=<time>: strictly after, oldest
 * first, cut to the limit, then cut just before a reply still being written.
 * Its socket answers join_channel with channel_joined and sends only what a
 * test tells it to.
 */
export class FakeRoom {
  baseUrl = '';
  readonly rows: Row[] = [];
  /** The `after` of every poll, in order. */
  readonly polls: string[] = [];
  readonly sockets = new Set<WebSocket>();
  /** Channels joined, one entry per join. */
  readonly joins: string[] = [];
  /** Called before a join is answered: what happens in that gap. */
  onJoin: () => void = () => {};
  /** The next polls to fail with a 500. */
  failPolls = 0;
  /** Set to hold every poll's answer until the promise settles. */
  pollGate: Promise<void> | null = null;

  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '', 'http://fake.invalid');
    const after = url.searchParams.get('after') ?? '';
    this.polls.push(after);
    await this.pollGate;
    res.setHeader('Content-Type', 'application/json');
    if (this.failPolls > 0) {
      this.failPolls--;
      res.statusCode = 500;
      res.end(JSON.stringify({ errors: [{ code: 'server_error', message: 'fake failure' }] }));
      return;
    }
    const data = this.list(after, Number(url.searchParams.get('limit')));
    // The real API answers null, not [], when nothing matches.
    res.end(JSON.stringify({ data: data.length ? data : null, meta: { count: data.length } }));
  });

  async start(): Promise<this> {
    this.server.on('upgrade', (req, socket, head) => {
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (raw) => {
          const event = JSON.parse(raw.toString());
          if (event.type !== 'join_channel') return;
          this.onJoin();
          this.sockets.add(ws);
          ws.on('close', () => this.sockets.delete(ws));
          this.joins.push(event.payload.channel);
          ws.send(JSON.stringify({ type: 'channel_joined', channel: event.payload.channel }));
        });
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const { port } = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}/api/v1/agent-hub`;
    return this;
  }

  async stop(): Promise<void> {
    this.drop();
    this.wss.close();
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Save a message; say nothing on the socket. */
  save(id: string, time: string, opts: { streaming?: boolean } = {}): void {
    this.rows.push({ id, us: micros(time), content: `text of ${id}`, streaming: !!opts.streaming });
    this.rows.sort((a, b) => (a.us < b.us ? -1 : a.us > b.us ? 1 : 0));
  }

  /** Send the socket's new_message for a saved message. */
  push(id: string): void {
    this.send({ type: 'new_message', payload: this.json(this.row(id)) });
  }

  post(id: string, time: string): void {
    this.save(id, time);
    this.push(id);
  }

  /** The reply is written: a poll hands it out, at the time it was started. */
  finish(id: string): void {
    this.row(id).streaming = false;
  }

  send(event: unknown): void {
    for (const ws of this.sockets) ws.send(JSON.stringify(event));
  }

  /** Cut every connection. */
  drop(): void {
    for (const ws of this.wss.clients) ws.terminate();
    this.sockets.clear();
  }

  private row(id: string): Row {
    return this.rows.find((r) => r.id === id)!;
  }

  private list(after: string, limit: number): unknown[] {
    const page = this.rows.filter((r) => r.us > micros(after)).slice(0, limit);
    const held = page.find((r) => r.streaming);
    return page.filter((r) => !held || r.us < held.us).map((r) => this.json(r));
  }

  private json(r: Row): unknown {
    return {
      message_id: r.id,
      grupr_id: GRUPR_ID,
      content: r.content,
      sender_id: 'user-1',
      created_at: goTime(r.us),
    };
  }
}
