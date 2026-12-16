import { describe, expect, it } from 'vitest';
import type { Message } from '../src';
import { CHECKS_AFTER_JOIN_MS, OWED_FOR_MS, RoomReader, justBefore, timeKey } from '../src/room-reader';

const at = (s: string) => `2026-12-16T12:00:${s}Z`;
const msg = (id: string, created_at: string, is_streaming = false) =>
  ({ message_id: id, created_at, is_streaming }) as Message;

/** A reader on a clock the test moves, over a room that answers `page`. */
function setup() {
  const s = {
    clock: 0,
    page: [] as Message[],
    polls: 0,
    reader: null as unknown as RoomReader,
    async read(): Promise<string[]> {
      return (await s.reader.read()).map((m) => m.message_id);
    },
  };
  s.reader = new RoomReader(
    async () => {
      s.polls++;
      return s.page;
    },
    at('00'),
    () => s.clock,
  );
  return s;
}

describe('RoomReader', () => {
  it('asks again for an owed message after 2 s, then at growing intervals up to 15 s, for ten minutes', async () => {
    const s = setup();
    await s.read();
    expect(s.reader.dueIn()).toBeNull();

    s.reader.brought('held', at('05'));
    const waits: number[] = [];
    for (let due = s.reader.dueIn(); due !== null; due = s.reader.dueIn()) {
      waits.push(due);
      s.clock += due;
      expect(await s.read()).toEqual([]);
    }
    expect(waits.slice(0, 7)).toEqual([0, 2000, 4000, 8000, 15000, 15000, 15000]);
    expect(Math.max(...waits)).toBe(15000);
    expect(s.clock).toBeGreaterThanOrEqual(OWED_FOR_MS);
    expect(s.clock).toBeLessThan(OWED_FOR_MS + 15000);

    // Given up on, not skipped: the next read still hands it out.
    s.reader.wake();
    s.page = [msg('held', at('05'))];
    expect(await s.read()).toEqual(['held']);
  });

  it('reads at once, and starts again at 2 s, when the socket brings something new', async () => {
    const s = setup();
    s.reader.brought('a', at('05'));
    for (const due of [0, 2000, 4000]) {
      expect(s.reader.dueIn()).toBe(due);
      s.clock += due;
      await s.read();
    }
    s.reader.brought('b', at('06'));
    expect(s.reader.dueIn()).toBe(0);
    await s.read();
    expect(s.reader.dueIn()).toBe(2000);
  });

  it('asks once, at its own time, for a message the room has moved past', async () => {
    const s = setup();
    s.reader.brought('hidden', at('05'));
    await s.read();
    s.page = [msg('next', at('06'))];
    s.reader.brought('next', at('06'));
    expect(await s.read()).toEqual(['next']);
    expect(s.reader.dueIn()).toBe(0);
    expect(await s.read()).toEqual([]);
    expect(s.reader.dueIn()).toBeNull();

    // Its save began before that of `next`, and ended after it.
    s.page = [msg('late', at('05.5')), msg('next', at('06'))];
    s.reader.brought('late', at('05.5'));
    expect(await s.read()).toEqual(['late']);
    expect(s.reader.dueIn()).toBeNull();
    s.reader.brought('late', at('05.5'));
    expect(s.reader.dueIn()).toBeNull();
  });

  it('never hands out a reply the API says is still being written, and does once it is finished', async () => {
    const s = setup();
    s.page = [msg('reply', at('05'), true), msg('post', at('06'))];
    s.reader.brought('post', at('06'));
    expect(await s.read()).toEqual(['post']);
    for (let i = 0; i < 100; i++) {
      s.clock += s.reader.dueIn()!;
      expect(await s.read()).toEqual([]);
    }
    expect(s.clock).toBeGreaterThan(OWED_FOR_MS); // owed for as long as it is being written
    s.page = [msg('reply', at('05')), msg('post', at('06'))];
    s.reader.brought('reply', undefined); // an event that gives no time
    expect(s.reader.dueIn()).toBe(0);
    expect(await s.read()).toEqual(['reply']);
    expect(s.reader.dueIn()).toBeNull();
  });

  it('hands nothing out twice when events come after more than a thousand others', async () => {
    const s = setup();
    const time = (i: number) => at(`01.${String(i).padStart(6, '0')}`);
    for (let i = 0; i < 1300; i++) {
      s.page = [msg(`m${i}`, time(i))];
      s.reader.wake();
      expect(await s.read()).toEqual([`m${i}`]);
    }
    s.page = Array.from({ length: 50 }, (_, i) => msg(`m${i}`, time(i)));
    for (let i = 0; i < 1300; i++) s.reader.brought(`m${i}`, time(i));
    expect(s.reader.dueIn()).toBeNull();
  });

  it('gives up on a reply no longer listed', async () => {
    const s = setup();
    s.page = [msg('reply', at('05'), true), msg('post', at('06'))];
    s.reader.brought('post', at('06'));
    await s.read();
    s.page = [msg('post', at('06'))];
    s.clock += s.reader.dueIn()!;
    expect(await s.read()).toEqual([]);
    expect(s.reader.dueIn()).toBeNull();
  });

  it('reads again three times after a join, whatever the socket says', async () => {
    const s = setup();
    s.reader.joined();
    expect(s.reader.dueIn()).toBe(0);
    await s.read();
    const reads: number[] = [];
    for (let due = s.reader.dueIn(); due !== null; due = s.reader.dueIn()) {
      s.clock += due;
      reads.push(s.clock);
      await s.read();
    }
    expect(reads).toEqual(CHECKS_AFTER_JOIN_MS);
  });

  it('owes nothing for an event that follows the message itself, whatever time it gives', async () => {
    const s = setup();
    s.page = [msg('reply', at('05'))];
    s.reader.brought('reply', undefined);
    expect(await s.read()).toEqual(['reply']);
    s.reader.brought('reply', at('09'));
    expect(s.reader.dueIn()).toBeNull();
  });
});

it('hands out nothing, and forgets nothing, when one of a read\'s polls fails', async () => {
  let fail = true;
  const early = msg('early', '2026-12-16T11:59:59Z');
  const reader = new RoomReader(async (after) => {
    if (after < at('00')) return [early];
    if (fail) throw new Error('fake failure');
    return [msg('a', at('01'))];
  }, at('00'));
  reader.brought('early', early.created_at);
  await expect(reader.read()).rejects.toThrow('fake failure');
  fail = false;
  expect((await reader.read()).map((m) => m.message_id)).toEqual(['early', 'a']);
  expect(reader.dueIn()).toBeNull();
});

describe('timeKey', () => {
  it('sorts by instant, to the nanosecond, whatever the zone or the zeros dropped', () => {
    const inOrder = [
      '2026-12-16T12:00:44Z',
      '2026-12-16T12:00:44.000001Z',
      '2026-12-16T12:00:44.5Z',
      '2026-12-16T12:00:44.512345Z',
      '2026-12-16T12:00:44.512345001Z',
      '2026-12-16T07:00:44.52-05:00',
      '2026-12-16T12:00:45Z',
    ];
    const keys = inOrder.map((t) => timeKey(t)!);
    expect([...keys].sort()).toEqual(keys);
    expect(new Set(keys).size).toBe(keys.length);
    expect(timeKey('2026-12-16T12:00:44.50Z')).toBe(timeKey('2026-12-16T12:00:44.5+00:00'));
  });

  it('is null for what the API would not read', () => {
    for (const s of ['', 'now', '2026-12-16', '2026-12-16T12:00:44', '2026-12-16 12:00:44Z', '2026-13-16T12:00:44Z']) {
      expect(timeKey(s)).toBeNull();
    }
  });

  it('steps back a microsecond over a second, a day and a year', () => {
    expect(justBefore(timeKey('2026-12-16T12:00:44.5Z')!)).toBe('2026-12-16T12:00:44.499999000Z');
    expect(justBefore(timeKey('2027-01-01T00:00:00Z')!)).toBe('2026-12-31T23:59:59.999999000Z');
  });
});
