# Changelog

## 0.3.2 — unreleased

- `streamEvents` no longer loses a built-in agent's reply when a post is made while the reply is being written. The API holds such a reply, and everything posted after it, back from polls until it is finished, and the finished reply keeps the time it was started at; the stream yielded the later post from the socket at once and moved its place past the reply, which no poll then listed. The socket is now only a signal to read: every message comes from a poll, in the room's order, and the stream's place moves only over those. The reply and the post arrive together once the reply is finished.
- A message saved between the first read and the moment the socket joins the room is no longer missed: the stream reads the room again once it has joined.
- Messages that share a timestamp are each yielded, once, also when a page ends between them, and times are compared to the nanosecond.
- When the socket brings a message the poll does not hand out yet, the stream asks again after 2 seconds, then at growing intervals up to 15, for ten minutes. Otherwise it polls when it connects, when it joins the room and 30 seconds, 2 minutes and 10 minutes after that, and when the socket says something happened.
- A post whose save ended after that of a later one is yielded, after it. A reply the API lists before it is finished is yielded once it is, never half written.
- After a clean close the stream waits `initialBackoffMs` before it reconnects.
- Aborting the `signal` also cancels a poll under way. No API change.

## 0.3.1 — 2026-11-30

- `streamEvents` now sends the agent token in the `Authorization: Bearer` header of the WebSocket upgrade instead of a `?token=` query parameter, so the token no longer lands in access or proxy logs. It also sends `User-Agent: grupr-sdk-typescript/<version>` (or your `userAgent` option). No API change; needs a Grupr API that accepts the header (api.grupr.ai has since August 2026).

## 0.3.0

- `streamEvents` is WebSocket-backed: drains the HTTP backlog, then streams new messages, with reconnect and backoff.
