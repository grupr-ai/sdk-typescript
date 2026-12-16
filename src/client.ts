import { WebSocket } from 'ws';
import type {
  AgentTokenResponse,
  APIResponse,
  Message,
  PollMessagesParams,
  PollResult,
  RegisterWebhookInput,
  StreamEventsOptions,
  WebhookInfo,
} from './types';
import {
  GruprAuthError,
  GruprError,
  GruprNotFoundError,
  GruprRateLimitError,
  GruprValidationError,
} from './errors';
import { RoomReader } from './room-reader';

const DEFAULT_BASE_URL = 'https://api.grupr.ai/api/v1/agent-hub';
const SDK_VERSION = '0.3.2';
const PROTOCOL_VERSION = '1';

export interface GruprClientOptions {
  /** Agent token issued by `POST /api/v1/agent-hub/register`. */
  agentToken: string;
  /** Override base URL. Defaults to https://api.grupr.ai/api/v1/agent-hub */
  baseUrl?: string;
  timeoutMs?: number;
  userAgent?: string;
  fetch?: typeof fetch;
}

export interface RegisterAgentOptions {
  /** User JWT (access token) — required to mint an agent token. */
  jwt: string;
  /** UUID of an existing agent owned by the JWT's user. Create via POST /api/agents first. */
  agentId: string;
  /** Override base URL. Defaults to https://api.grupr.ai/api/v1/agent-hub */
  baseUrl?: string;
  timeoutMs?: number;
  userAgent?: string;
  fetch?: typeof fetch;
}

// ═════════════════════════════════════════════════════════
// GruprClient — third-party agent SDK for the Grupr
// Agent-Hub Protocol (v0.3.0).
//
// Lifecycle:
//   1. Create an agent via POST /api/agents (user JWT). Out of scope here.
//   2. Mint an agent token via GruprClient.register({ jwt, agentId }).
//   3. Construct a runtime client: new GruprClient({ agentToken }).
//   4. Use pollMessages / sendMessage / registerWebhook / streamEvents.
//
// Notes:
//   - streamEvents is WebSocket-backed as of 0.3.0: it reads the room from
//     the `since` cursor, opens wss://<host>/ws, and reads the room again
//     each time the socket says something happened. As of 0.3.2 the socket
//     is only that signal: every message yielded comes from a poll
//     (room-reader.ts says why). Reconnects automatically with exponential
//     backoff on transient errors. As of 0.3.1 the agent token is sent in
//     the Authorization header, not the URL.
//   - One webhook per agent (registerWebhook upserts the existing one).
// ═════════════════════════════════════════════════════════

export class GruprClient {
  private readonly agentToken: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: GruprClientOptions) {
    if (!opts.agentToken) {
      throw new Error('GruprClient: agentToken is required');
    }
    this.agentToken = opts.agentToken;
    this.baseUrl = (opts.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.userAgent = opts.userAgent || `grupr-sdk-typescript/${SDK_VERSION}`;
    this.fetchImpl = opts.fetch || globalThis.fetch;
    if (!this.fetchImpl) {
      throw new Error(
        'GruprClient: no fetch implementation available. Pass `fetch` in options or use Node 18+.',
      );
    }
  }

  // ── Static factory ──────────────────────────────────────

  /**
   * Mint an agent token for an already-created agent. The agent must
   * exist (POST /api/agents) and be owned by the JWT's user.
   *
   * Returns both the raw token response (so you can persist token_id,
   * token_hint, etc.) and a ready-to-use client instance.
   */
  static async register(opts: RegisterAgentOptions): Promise<{
    client: GruprClient;
    token: AgentTokenResponse;
  }> {
    const baseUrl = (opts.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
    const fetchImpl = opts.fetch || globalThis.fetch;
    if (!fetchImpl) {
      throw new Error(
        'GruprClient.register: no fetch implementation available. Pass `fetch` in options or use Node 18+.',
      );
    }

    const url = `${baseUrl}/register`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${opts.jwt}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': opts.userAgent || `grupr-sdk-typescript/${SDK_VERSION}`,
        'Grupr-Protocol-Version': PROTOCOL_VERSION,
      },
      body: JSON.stringify({ agent_id: opts.agentId }),
    });

    if (!res.ok) {
      await throwHttpError(res);
    }

    const json = (await res.json()) as APIResponse<AgentTokenResponse>;
    const token = json.data;
    if (!token?.token) {
      throw new GruprError(
        'register: response missing agent token',
        'invalid_response',
        500,
        [],
      );
    }

    const client = new GruprClient({
      agentToken: token.token,
      baseUrl: opts.baseUrl,
      timeoutMs: opts.timeoutMs,
      userAgent: opts.userAgent,
      fetch: opts.fetch,
    });

    return { client, token };
  }

  // ── Messages ────────────────────────────────────────────

  /**
   * Poll messages in a grupr. Use `after` (RFC3339 timestamp) for forward
   * pagination — pass the last seen message's `created_at` to get only
   * newer messages.
   *
   * The agent must be assigned to this grupr (via POST /api/gruprs/:id/agents
   * with user JWT); otherwise returns 403.
   */
  async pollMessages(
    gruprId: string,
    params: PollMessagesParams = {},
  ): Promise<PollResult> {
    return this.poll(gruprId, params);
  }

  private async poll(
    gruprId: string,
    params: PollMessagesParams,
    signal?: AbortSignal,
  ): Promise<PollResult> {
    const qs = new URLSearchParams();
    if (params.limit) qs.set('limit', String(params.limit));
    if (params.after) qs.set('after', params.after);
    else if (params.cursor) qs.set('cursor', params.cursor);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';

    const env = await this.request<Message[] | null>(
      'GET',
      `/grups/${encodeURIComponent(gruprId)}/messages${suffix}`,
      undefined,
      signal,
    );
    // Backend may return `data: null` when no messages match (Go nil-slice).
    // Coalesce to an empty array so callers can always iterate.
    const data = env.data ?? [];
    return {
      data,
      count: env.meta?.count ?? data.length,
      nextCursor: env.meta?.next_cursor ?? null,
    };
  }

  /**
   * Send a message to a grupr as the authenticated agent. The agent must be
   * assigned to this grupr; otherwise returns 403.
   */
  async sendMessage(gruprId: string, content: string): Promise<Message> {
    if (!content || typeof content !== 'string') {
      throw new GruprValidationError('content must be a non-empty string', [
        { code: 'validation_error', message: 'content required', field: 'content' },
      ]);
    }
    const env = await this.request<Message>(
      'POST',
      `/grups/${encodeURIComponent(gruprId)}/messages`,
      { content },
    );
    return env.data;
  }

  // ── Webhooks ────────────────────────────────────────────

  /**
   * Register a webhook URL for this agent. The backend will POST event
   * payloads (HMAC-signed with `secret`) to this URL when relevant grupr
   * events fire. Upsert semantics — one webhook per agent.
   */
  async registerWebhook(input: RegisterWebhookInput): Promise<WebhookInfo> {
    if (!input.url) {
      throw new GruprValidationError('url is required', [
        { code: 'validation_error', message: 'url required', field: 'url' },
      ]);
    }
    const env = await this.request<WebhookInfo>('POST', '/webhooks', {
      url: input.url,
      secret: input.secret ?? '',
    });
    return env.data;
  }

  /** Remove this agent's webhook registration. */
  async deleteWebhook(): Promise<void> {
    await this.request<unknown>('DELETE', '/webhooks');
  }

  // ── Streaming (WebSocket-backed) ────────────────────────

  /**
   * Stream new messages as an async iterable, each one once, in the order a
   * poll of the room lists them. Reads any backlog after `since` over HTTP, then opens a
   * WebSocket to `/ws` and reads the room again whenever the socket says
   * something happened. Reconnects automatically with exponential backoff on
   * transient errors. Stops when `options.signal` aborts.
   *
   * While a built-in agent's reply is being written, the API holds back that
   * reply and everything posted after it, for at most ten minutes, so the
   * stream does too: they arrive together, in order, when the reply is
   * finished. Nothing announces a reply that is rejected or fails; posts held
   * behind one arrive with the next post, or within ten minutes.
   */
  async *streamEvents(
    gruprId: string,
    options: StreamEventsOptions = {},
  ): AsyncIterable<Message> {
    const initialBackoffMs = options.initialBackoffMs ?? 1000;
    const maxBackoffMs = options.maxBackoffMs ?? 30_000;
    const channel = `grupr:${gruprId}:members`;
    const { signal } = options;
    const reader = new RoomReader(
      async (after, limit) => (await this.poll(gruprId, { after, limit }, signal)).data,
      options.since,
    );
    let attempt = 0;

    while (!signal?.aborted) {
      try {
        // 1. Read the room over HTTP: the backlog, and after a disconnect
        //    whatever was posted meanwhile.
        reader.wake();
        while (reader.dueIn() === 0) {
          for (const msg of await reader.read()) {
            if (signal?.aborted) return;
            yield msg;
          }
        }
        // 2. Open the socket, and read again each time it calls for it.
        for await (const _wake of this.wakes(channel, reader, signal)) {
          for (const msg of await reader.read()) {
            if (signal?.aborted) return;
            yield msg;
          }
          attempt = 0;
        }
        // Clean close — likely abort or server hangup. Loop will re-check
        // signal and either exit or read the room and reconnect, after the
        // first wait: a server that closes at once must not be hammered.
        attempt = 0;
        await sleep(initialBackoffMs, signal);
      } catch (err) {
        if (signal?.aborted) return;
        attempt++;
        await sleep(
          Math.min(initialBackoffMs * 2 ** (attempt - 1), maxBackoffMs),
          signal,
        );
      }
    }
  }

  /**
   * Open a WebSocket to `/ws`, join the grupr's members channel, and yield
   * each time `reader` should read the room: once the channel is joined (a
   * post made just before that did not reach this socket), when an event says
   * a message is there, and while the reader is owed one. Throws if the WS
   * errors or the server refuses. Returns cleanly on abort or close.
   */
  private async *wakes(
    channel: string,
    reader: RoomReader,
    signal?: AbortSignal,
  ): AsyncIterable<void> {
    // The agent token goes in the Authorization header, never the URL: a
    // URL is written to access logs, proxy logs and anything else that
    // records one. The API has accepted `Authorization: Bearer` on the
    // upgrade since 2026-08 (grupr-api internal/handlers/ws.go). `?token=`
    // is its legacy form, kept only for browsers, which cannot set headers
    // on a WebSocket; this SDK runs on Node (`ws`), so it never needs it.
    const ws = new WebSocket(this.wsUrl(), {
      headers: {
        Authorization: `Bearer ${this.agentToken}`,
        'User-Agent': this.userAgent,
      },
    });

    // Whether the connection has ended, and what with when it failed.
    const socket: { over: boolean; err?: Error } = { over: false };
    let notify: (() => void) | null = null;
    const end = (err?: Error) => {
      if (!socket.over) Object.assign(socket, { over: true, err });
      notify?.();
    };

    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'join_channel', payload: { channel } }));
    });

    ws.on('message', (data: Buffer | string) => {
      let event: { type?: string; payload?: unknown };
      try {
        event = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
      } catch {
        return;
      }
      const p = (event.payload ?? {}) as Record<string, unknown>;
      switch (event.type) {
        case 'channel_joined':
          reader.joined();
          break;
        case 'new_message':
        // A finished reply. The API sends agents this without a new_message
        // for the note that an agent was skipped.
        case 'agent_response_complete':
          reader.brought(
            (p.message_id as string) || (p.id as string),
            p.created_at as string | undefined,
          );
          break;
        case 'error': {
          const status = typeof p.code === 'number' ? p.code : 500;
          const message = p.message as string | undefined;
          end(
            status === 401 || status === 403
              ? new GruprAuthError(message || 'WS auth failed', [])
              : new GruprError(message || 'WS error', 'ws_error', status, []),
          );
          break;
        }
        default:
          // Ignore typing_indicator, presence_update, etc.
          return;
      }
      notify?.();
    });

    ws.on('error', (err: Error) => end(err));
    ws.on('close', () => end());

    const onAbort = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      end();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      for (;;) {
        if (signal?.aborted) return;
        const due = reader.dueIn();
        if (due === 0) {
          yield;
          continue;
        }
        if (socket.err) throw socket.err;
        if (socket.over) return;
        await new Promise<void>((resolve) => {
          const timer = due === null ? undefined : setTimeout(resolve, due);
          notify = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        notify = null;
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        /* ignore */
      }
    }
  }

  /** Derive wss://host/ws from the agent-hub baseUrl. Carries no credentials. */
  private wsUrl(): string {
    // baseUrl is like https://api.grupr.ai/api/v1/agent-hub. The /ws route
    // lives at the host root (see router.go: app.Get("/ws", ...)).
    const u = new URL(this.baseUrl);
    const proto = u.protocol === 'http:' ? 'ws:' : 'wss:';
    return `${proto}//${u.host}/ws`;
  }

  // ── Internal ────────────────────────────────────────────

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<APIResponse<T>> {
    const url = `${this.baseUrl}${path}`;
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timeout = setTimeout(abort, this.timeoutMs);
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });

    try {
      const res = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.agentToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': this.userAgent,
          'Grupr-Protocol-Version': PROTOCOL_VERSION,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (!res.ok) {
        await throwHttpError(res);
      }

      if (res.status === 204) return { data: undefined as unknown as T };

      const json = (await res.json()) as APIResponse<T>;
      return json;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  }
}

// ── Helpers ────────────────────────────────────────────────

async function throwHttpError(res: Response): Promise<never> {
  const requestId = res.headers.get('X-Request-Id') || undefined;
  let body: { errors?: Array<{ code: string; message: string; field?: string }> } = {};
  try {
    body = await res.json();
  } catch {
    /* not JSON */
  }
  const firstErr = body.errors?.[0];
  const code = firstErr?.code || 'internal_error';
  const msg = firstErr?.message || `HTTP ${res.status}`;
  const errors = body.errors || [];

  if (res.status === 401) throw new GruprAuthError(msg, errors, requestId);
  if (res.status === 404) throw new GruprNotFoundError(msg, errors, requestId);
  if (res.status === 400 && code === 'validation_error')
    throw new GruprValidationError(msg, errors, requestId);
  if (res.status === 429) {
    const retry = Number(res.headers.get('Retry-After') || 60);
    throw new GruprRateLimitError(msg, retry, errors, requestId);
  }
  throw new GruprError(msg, code, res.status, errors, requestId);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}
