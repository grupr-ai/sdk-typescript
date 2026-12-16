import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GruprClient, type Message, type StreamEventsOptions } from '../src';
import { FakeRoom, GRUPR_ID, TOKEN } from './fake-room';

const at = (s: string) => `2026-12-16T12:00:${s}Z`;
const SINCE = at('00');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(what: string, ok: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

let room: FakeRoom;
let stops: Array<() => Promise<void>>;

beforeEach(async () => {
  room = await new FakeRoom().start();
  stops = [];
});

afterEach(async () => {
  for (const stop of stops) await stop();
  await room.stop();
});

/** Follow the room in the background; got fills with what is yielded. */
function follow(options: StreamEventsOptions = {}) {
  const ac = new AbortController();
  const got: Message[] = [];
  const client = new GruprClient({ agentToken: TOKEN, baseUrl: room.baseUrl });
  const done = (async () => {
    for await (const msg of client.streamEvents(GRUPR_ID, {
      since: SINCE,
      initialBackoffMs: 20,
      maxBackoffMs: 100,
      signal: ac.signal,
      ...options,
    })) {
      got.push(msg);
    }
  })();
  const stop = async () => {
    ac.abort();
    await done;
  };
  stops.push(stop);
  return { got, ids: () => got.map((m) => m.message_id).join(','), stop };
}

/** The stream has joined, and has had time to read the room after it. */
async function settled(joins = 1): Promise<void> {
  await until('the join', () => room.joins.length >= joins);
  await sleep(100);
}

describe('streamEvents and a reply still being written', () => {
  it('yields nothing past the reply, then both in order once it finishes', async () => {
    const stream = follow();
    await settled();
    room.save('reply', at('10.25'), { streaming: true });
    room.post('post', at('11'));
    await sleep(300);
    expect(stream.ids()).toBe('');

    room.finish('reply');
    room.push('reply');
    await until('both', () => stream.got.length >= 2);
    expect(stream.ids()).toBe('reply,post');
    expect(stream.got[0].content).toBe('text of reply');
    await sleep(100);
    expect(stream.ids()).toBe('reply,post');
  });

  it('reads again on agent_response_complete alone', async () => {
    const stream = follow();
    await settled();
    room.save('reply', at('10'), { streaming: true });
    room.post('post', at('11'));
    await sleep(50);
    room.finish('reply');
    room.send({ type: 'agent_response_complete', payload: { message_id: 'reply', full_content: 'x' } });
    await until('both', () => stream.got.length >= 2, 1000);
    expect(stream.ids()).toBe('reply,post');
  });

  it('asks again after two seconds when nothing says the reply finished', async () => {
    const stream = follow();
    await settled();
    room.save('reply', at('10'), { streaming: true });
    room.post('post', at('11'));
    await sleep(50);
    const polls = room.polls.length;
    room.finish('reply');
    await sleep(1000);
    expect(room.polls.length).toBe(polls);
    await until('both', () => stream.got.length >= 2, 2000);
    expect(stream.ids()).toBe('reply,post');
  });

  it('yields a reply that was started before `since`, once the socket brings it', async () => {
    room.save('older', at('01'));
    room.save('reply', at('02'), { streaming: true });
    const stream = follow({ since: at('03') });
    await settled();
    room.post('post', at('04'));
    await until('the post', () => stream.got.length >= 1);
    room.finish('reply');
    room.push('reply');
    await until('the reply', () => stream.got.length >= 2);
    room.push('reply');
    room.post('later', at('05'));
    await until('the later post', () => stream.got.length >= 3);
    expect(stream.ids()).toBe('post,reply,later');
  });
});

describe('streamEvents and what the socket misses', () => {
  it('yields a post saved between the first read and the join', async () => {
    room.onJoin = () => room.save('missed', at('01'));
    const stream = follow();
    await until('the post', () => stream.got.length >= 1);
    expect(stream.ids()).toBe('missed');
  });

  it('keeps its place over a reconnect', async () => {
    const stream = follow();
    await settled();
    room.post('first', at('01'));
    await until('the first post', () => stream.got.length >= 1);
    room.save('reply', at('02'), { streaming: true });
    room.post('post', at('03'));
    await sleep(50);

    room.drop();
    room.finish('reply');
    room.save('while away', at('04'));
    await settled(2);
    room.push('post'); // the socket repeats itself
    room.post('after', at('05'));
    await until('all five', () => stream.got.length >= 5);
    await sleep(100);
    expect(stream.ids()).toBe('first,reply,post,while away,after');
  });

  it('reads again when a poll fails, from the same place', async () => {
    const stream = follow();
    await settled();
    room.failPolls = 2;
    room.post('post', at('01'));
    await until('the post', () => stream.got.length >= 1);
    await sleep(100);
    expect(stream.ids()).toBe('post');
  });
});

describe('streamEvents and message times', () => {
  it('yields a post whose save ended after that of a later one', async () => {
    const stream = follow();
    await settled();
    room.post('p', at('11'));
    await until('p', () => stream.got.length >= 1);
    room.post('r', at('10.9'));
    await until('r', () => stream.got.length >= 2);
    room.push('p');
    room.push('r');
    room.post('q', at('12'));
    await until('q', () => stream.got.length >= 3);
    expect(stream.ids()).toBe('p,r,q');
  });

  it('orders times whose trailing zeros the API dropped', async () => {
    const stream = follow({ since: at('44') });
    await settled();
    // As strings the first three sort the other way round.
    for (const [id, time] of [['a', at('44.5')], ['b', at('44.51')], ['c', at('44.512345')], ['d', at('44.6')], ['e', at('45')]]) {
      room.post(id, time);
      await until(id, () => stream.ids().endsWith(id), 1000);
    }
    expect(stream.ids()).toBe('a,b,c,d,e');
    expect(stream.got[0].created_at).toBe(at('44.5'));
  });

  it('yields a second message saved at the same time as the last one', async () => {
    const stream = follow();
    await settled();
    room.post('a', at('01.5'));
    await until('a', () => stream.got.length >= 1);
    room.post('b', at('01.5'));
    await until('b', () => stream.got.length >= 2);
    room.post('c', at('02'));
    await until('c', () => stream.got.length >= 3);
    expect(stream.ids()).toBe('a,b,c');
  });

  it('loses and repeats nothing when a page ends inside a run of equal times', async () => {
    const want: string[] = [];
    for (let i = 0; i < 130; i++) {
      want.push(`m${i}`);
      // m47 to m56 share one time; a page holds 50.
      const us = i < 47 ? i : i < 57 ? 47 : i;
      room.save(`m${i}`, at(`01.${String(us).padStart(6, '0')}`));
    }
    const stream = follow();
    await until('the backlog', () => stream.got.length >= want.length);
    await settled();
    expect(stream.ids()).toBe(want.join(','));
  });

  it('starts from now when `since` is not a time the API reads', async () => {
    const stream = follow({ since: 'yesterday' });
    await settled();
    expect(Math.abs(Date.parse(room.polls[0]) - Date.now())).toBeLessThan(60_000);
    room.post('post', new Date(Date.now() + 60_000).toISOString());
    await until('the post', () => stream.got.length >= 1);
  });
});

describe('streamEvents and its polls', () => {
  it('waits before it reconnects to a server that closes at once', async () => {
    room.onJoin = () => setTimeout(() => room.drop(), 1);
    follow({ initialBackoffMs: 100 });
    await settled();
    await sleep(500);
    expect(room.joins.length).toBeLessThanOrEqual(7);
  });

  it('polls only when something happened', async () => {
    const stream = follow();
    await settled();
    expect(room.polls).toEqual([SINCE, SINCE]); // the backlog, then the join
    room.post('a', at('01'));
    await until('a', () => stream.got.length >= 1);
    room.push('a'); // an event for a message already yielded
    room.send({ type: 'typing_indicator', payload: {} });
    await sleep(2300);
    expect(room.polls.length).toBe(3);
  });

  it('reads once for a burst that arrives while it polls', async () => {
    const stream = follow();
    await settled();
    let open = () => {};
    room.pollGate = new Promise((r) => (open = r));
    room.post('a', at('01'));
    await until('the poll', () => room.polls.length === 3);
    for (let i = 2; i < 30; i++) room.post(`m${i}`, at(String(i).padStart(2, '0')));
    await sleep(50);
    open();
    await until('the burst', () => stream.got.length >= 29);
    await sleep(100);
    expect(new Set(stream.got.map((m) => m.message_id)).size).toBe(29);
    expect(room.polls.length).toBeLessThanOrEqual(4);
  });

  it('ends promptly on abort while a poll is under way', async () => {
    const stream = follow();
    await settled();
    let open = () => {};
    room.pollGate = new Promise((r) => (open = r));
    room.post('a', at('01'));
    await until('the poll', () => room.polls.length === 3);
    const started = Date.now();
    await stream.stop();
    expect(Date.now() - started).toBeLessThan(500);
    expect(stream.ids()).toBe('');
    open();
  });
});
