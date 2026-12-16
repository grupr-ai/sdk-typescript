// Reading a room in order, for streamEvents. Internal: not exported from the
// package.
//
// The rule: the socket says that something happened, a poll says what. Every
// message streamEvents yields was handed out by a poll, in the poll's order,
// and the cursor moves only over those.
//
// Why the socket's own copy is never yielded: the API's poll holds back a
// built-in agent's reply that is still being written, and everything saved
// after it, because the finished reply keeps the time it was started at. A
// post made meanwhile still arrives on the socket. Yielding it would put the
// caller's place past the reply, and a poll after that place never lists the
// reply.

import type { Message } from './types';

/** A poll: the room's messages strictly after a time, oldest first. */
export type ListAfter = (after: string, limit: number) => Promise<Message[]>;

/** Messages asked for at a time. A full page means there may be more. */
export const PAGE = 50;
/** The first wait before asking again for what a poll has not handed out. */
export const RETRY_FIRST_MS = 2_000;
/** The longest such wait; each one is double the last until then. */
export const RETRY_MAX_MS = 15_000;
/**
 * How long a message the socket brought is asked for. The API holds a post
 * back for at most ten minutes after the reply ahead of it was started; one
 * not listed by then was hidden or deleted.
 */
export const OWED_FOR_MS = 10 * 60_000;
/**
 * When the room is read again after a join, whatever the socket says. A post
 * that was held back before the join, behind a reply that is then rejected or
 * fails, is announced by nothing: the socket brought it to nobody here, and
 * agents get no event for such an end.
 */
export const CHECKS_AFTER_JOIN_MS = [30_000, 2 * 60_000, OWED_FOR_MS];
/** How many handed-out ids are remembered, so their events cause no poll. */
const REMEMBERED = 1_000;

/** A message known of, from the socket or a poll, and not handed out yet. */
interface Owed {
  /** Its created_at as a timeKey; null when the event carried none. */
  key: string | null;
  broughtAt: number;
  /** When it was last asked for; null when it is to be asked for at once. */
  askedAt: number | null;
  /** The last poll that listed it said it is still being written. */
  writing: boolean;
  /** It has been asked for at its own time (see readBehind). */
  alone: boolean;
}

export class RoomReader {
  /** Where the stream began, as a timeKey. */
  private readonly start: string;
  /** The newest created_at handed out, as the API wrote it (first: since). */
  private cursor: string;
  private cursorKey: string;
  /** The messages handed out that share the cursor's time. */
  private readonly atCursor = new Set<string>();
  /** The messages handed out that were saved at or before the start. */
  private readonly early = new Set<string>();
  /** The last messages handed out, whatever their times, with those times. */
  private readonly recent = new Map<string, string | null>();
  /** The newest time among those no longer remembered in recent. */
  private forgotten = '';
  private readonly owed = new Map<string, Owed>();
  private readNow = false;
  /** Read strictly after the cursor's time (see read). */
  private pastRun = false;
  /** Reads in a row that left something owed, since the socket last spoke. */
  private misses = 0;
  private lastReadAt = 0;
  /** When to read the room whatever the socket says, the soonest first. */
  private checks: number[] = [];

  constructor(
    private readonly list: ListAfter,
    since: string | undefined,
    private readonly now: () => number = () => performance.now(),
  ) {
    // The API lists nothing after a time it cannot read, so such a `since`
    // has always meant "from now on".
    const at = since !== undefined && timeKey(since) !== null ? since : new Date().toISOString();
    this.cursor = at;
    this.cursorKey = this.start = timeKey(at)!;
  }

  /** Something may have changed in the room: read it again now. */
  wake(): void {
    this.readNow = true;
    this.misses = 0;
  }

  /** The socket has joined the room: from now on it says what happens. */
  joined(): void {
    this.wake();
    this.checks = CHECKS_AFTER_JOIN_MS.map((ms) => this.now() + ms);
  }

  /** The socket brought this message (createdAt: undefined if not said). */
  brought(id: string | undefined, createdAt: string | undefined): void {
    if (!id) {
      this.wake();
      return;
    }
    if (this.recent.has(id) || this.atCursor.has(id) || this.early.has(id)) return;
    const said = createdAt === undefined ? null : timeKey(createdAt);
    const key = said ?? this.owed.get(id)?.key ?? null;
    // From before what is remembered, so most likely handed out long ago.
    if (key !== null && key > this.start && key <= this.forgotten && !this.owed.has(id)) return;
    this.owed.set(id, { key, broughtAt: this.now(), askedAt: null, writing: false, alone: false });
    this.misses = 0;
  }

  /** Milliseconds until the next read is due; null when none is. */
  dueIn(): number | null {
    if (this.readNow) return 0;
    let at = this.checks[0] ?? Infinity;
    if (this.owed.size > 0) {
      for (const o of this.owed.values()) {
        if (o.askedAt === null) return 0;
      }
      at = Math.min(at, this.lastReadAt + Math.min(RETRY_FIRST_MS * 2 ** (this.misses - 1), RETRY_MAX_MS));
    }
    return at === Infinity ? null : Math.max(0, Math.ceil(at - this.now()));
  }

  /**
   * One read of the room: what is new in it, in order, each message once. A
   * full page leaves the next read due at once. When a poll fails this throws
   * and nothing has changed: the next read asks for the same messages.
   */
  async read(): Promise<Message[]> {
    this.readNow = false;
    const behind = await this.readBehind();

    const after = this.atCursor.size > 0 && !this.pastRun ? justBefore(this.cursorKey) : this.cursor;
    const askedAt = this.now();
    for (const o of this.owed.values()) {
      if (!this.isBehind(o.key)) o.askedAt = askedAt;
    }
    const page = await this.list(after, PAGE);
    this.checks = this.checks.filter((at) => at > askedAt);
    const listed = page.filter((m) => this.isNew(m));
    for (const m of listed) if (m.is_streaming) this.stillWriting(m);
    const fresh = listed.filter((m) => !m.is_streaming);
    const full = page.length >= PAGE;
    // A whole page of messages that share the cursor's time, all handed out:
    // from just before that time the same page would come back for ever.
    this.pastRun = full && fresh.length === 0 && after !== this.cursor;

    const out = [...behind, ...fresh];
    for (const m of out) this.handOut(m);
    if (full && (fresh.length > 0 || this.pastRun)) this.readNow = true;
    else this.settle();
    return out;
  }

  /**
   * Messages known of whose times no poll from the cursor lists. Each is
   * asked for at its own time. They are:
   * - a reply that was being written when the stream began, or, where this
   *   machine's clock runs ahead of the API's, a new post;
   * - a post whose save began before, and ended after, that of one already
   *   handed out;
   * - a reply the API listed while it was still being written, as it does
   *   after ten minutes, and now finished.
   * Only what is known of is handed out; the rest of such a page is from
   * before the stream, or was handed out.
   */
  private async readBehind(): Promise<Message[]> {
    const found = new Map<string, Message>();
    const waiting = [...this.owed].filter(([, o]) => this.isBehind(o.key));
    waiting.sort(([, a], [, b]) => (a.key! < b.key! ? -1 : 1));
    for (const [id, o] of waiting) {
      if (found.has(id)) continue; // an earlier one's page had it
      Object.assign(o, { askedAt: this.now(), alone: true, writing: false });
      for (const m of await this.list(justBefore(o.key!), PAGE)) {
        if (!this.owed.has(m.message_id) || !this.isBehind(timeKey(m.created_at))) continue;
        if (m.is_streaming) this.stillWriting(m);
        else found.set(m.message_id, m);
      }
    }
    return [...found.values()];
  }

  /**
   * A poll listed a reply that is not finished. Its text is never handed out;
   * it is owed until it is finished, or ten minutes after the API last said
   * it is being written.
   */
  private stillWriting(m: Message): void {
    const at = this.now();
    const alone = this.owed.get(m.message_id)?.alone ?? false;
    this.owed.set(m.message_id, { key: timeKey(m.created_at), broughtAt: at, askedAt: at, writing: true, alone });
  }

  /**
   * Whether a poll from the cursor hands this message out for the first time.
   *
   * The API's `after` is strict and a cursor is only a time, so a message
   * saved in the same microsecond as the last one handed out (the rest of a
   * run cut by a page, or one saved just after the poll) is never listed
   * after it. Once something has been handed out, the poll therefore starts a
   * microsecond earlier, the database's precision, and what was already
   * handed out at that time is left out here, by id.
   */
  private isNew(m: Message): boolean {
    const key = timeKey(m.created_at);
    if (key === null) return !this.recent.has(m.message_id);
    if (key === this.cursorKey) return key > this.start && !this.atCursor.has(m.message_id);
    return key > this.cursorKey;
  }

  private handOut(m: Message): void {
    const key = timeKey(m.created_at);
    if (key !== null && key > this.cursorKey) {
      this.cursor = m.created_at;
      this.cursorKey = key;
      this.atCursor.clear();
    }
    if (key !== null && key <= this.start) this.early.add(m.message_id);
    else if (key === this.cursorKey) this.atCursor.add(m.message_id);
    this.owed.delete(m.message_id);
    this.recent.set(m.message_id, key);
    if (this.recent.size > REMEMBERED) {
      const [id, time] = this.recent.entries().next().value as [string, string | null];
      this.recent.delete(id);
      if (time !== null && time > this.forgotten) this.forgotten = time;
    }
  }

  /**
   * After a read: forget what no later poll can list, and set the retry. A
   * message the cursor has passed is asked for once at its own time; one not
   * listed there was hidden or deleted.
   */
  private settle(): void {
    for (const [id, o] of this.owed) {
      const tired = o.askedAt !== null && o.askedAt - o.broughtAt >= OWED_FOR_MS;
      const passed = o.key !== null && o.key > this.start && o.key < this.cursorKey;
      if (tired || (passed && o.alone && !o.writing)) this.owed.delete(id);
      else if (passed && !o.writing) o.askedAt = null;
    }
    this.misses++;
    this.lastReadAt = this.now();
  }

  /** Whether no poll from the cursor lists a message saved at this time. */
  private isBehind(key: string | null): boolean {
    return key !== null && (key <= this.start || key < this.cursorKey);
  }
}

const RFC3339 = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/;

/**
 * An RFC3339 time as a string that sorts by instant, exact to the
 * nanosecond: UTC, nine fraction digits. The API writes times with trailing
 * zeros dropped, so as plain strings "…44.5Z" sorts after "…44.512345Z", and
 * Date keeps only milliseconds. null when s is not such a time.
 */
export function timeKey(s: string): string | null {
  const m = RFC3339.exec(s);
  if (m === null) return null;
  const ms = Date.parse(m[1] + m[3]);
  if (Number.isNaN(ms)) return null;
  return withFraction(ms, (m[2] ?? '').padEnd(9, '0').slice(0, 9));
}

/** The time one microsecond before a timeKey, as a timeKey. */
export function justBefore(key: string): string {
  let ms = Date.parse(key.slice(0, 19) + 'Z');
  let ns = Number(key.slice(20, 29)) - 1_000;
  if (ns < 0) {
    ms -= 1_000;
    ns += 1_000_000_000;
  }
  return withFraction(ms, String(ns).padStart(9, '0'));
}

function withFraction(ms: number, nanos: string): string {
  return `${new Date(ms).toISOString().slice(0, 19)}.${nanos}Z`;
}
