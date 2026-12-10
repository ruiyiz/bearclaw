import assert from 'node:assert/strict';
import { test } from 'node:test';

import { jidForChannelKey, resolveRegistry } from '../agent-registry.js';
import type { NewMessage } from '../types.js';
import {
  AGENT_CHANNEL,
  AGENT_CHANNEL_DEFAULT_CAP,
  AGENT_CHANNEL_SENDER,
  AgentChannel,
  agentChannelJid,
  hashAgentChannelToken,
  isAgentChannelJid,
  isValidId,
  parseAgentChannelJid,
  parseTurnCap,
  verifyAgentChannelToken,
} from './agent-channel.js';

function makeChannel(cap = 3) {
  const rows: (NewMessage & { fromMe: boolean })[] = [];
  const dispatched: NewMessage[] = [];
  const ch = new AgentChannel({
    onMessage: (_jid, msg) => {
      rows.push({ ...msg, fromMe: false });
      dispatched.push(msg);
    },
    onChatMetadata: () => {},
    registeredAgents: () => ({
      [agentChannelJid('helper')]: {
        name: 'Helper',
        folder: 'helper',
        trigger: '',
        added_at: '',
      },
    }),
    onOutbound: (msg) => rows.push({ ...msg, fromMe: true }),
    hasMessage: (id) => rows.some((r) => r.id === id),
    inboundSince: (jid, since) =>
      rows.filter(
        (r) => r.chat_jid === jid && !r.fromMe && r.timestamp > since,
      ),
    turnCap: () => cap,
  });
  return { ch, rows, dispatched };
}

test('jid synthesis, parsing and ownership', () => {
  const jid = agentChannelJid('helper', 't-1');
  assert.equal(jid, `${AGENT_CHANNEL}:helper:t-1`);
  assert.equal(agentChannelJid('helper'), `${AGENT_CHANNEL}:helper`);
  assert.deepEqual(parseAgentChannelJid(jid), {
    folder: 'helper',
    threadId: 't-1',
  });
  assert.deepEqual(parseAgentChannelJid(agentChannelJid('helper')), {
    folder: 'helper',
  });
  assert.equal(parseAgentChannelJid('web:helper:t-1'), null);
  assert.equal(parseAgentChannelJid(`${AGENT_CHANNEL}:helper:`), null);
  assert.ok(isAgentChannelJid(jid));
  assert.ok(!isAgentChannelJid('web:helper:t-1'));

  const { ch } = makeChannel();
  assert.ok(ch.ownsJid(jid));
  assert.ok(!ch.ownsJid('web:helper:t-1'));
  assert.ok(!ch.ownsJid('tg:123'));
});

test('ids reject separators and junk', () => {
  assert.ok(isValidId('thread_01.a-b'));
  assert.ok(!isValidId('a:b'));
  assert.ok(!isValidId(''));
  assert.ok(!isValidId('x'.repeat(129)));
  assert.ok(!isValidId(42));
});

test('the bare channel name binds a folder through the registry', () => {
  assert.equal(
    jidForChannelKey('helper', AGENT_CHANNEL),
    agentChannelJid('helper'),
  );
  const resolved = resolveRegistry({
    helper: {
      name: 'Helper',
      channels: { [AGENT_CHANNEL]: { added_at: '2026-12-09' } },
    },
  });
  assert.equal(resolved[agentChannelJid('helper')]?.folder, 'helper');
  assert.equal(resolved[agentChannelJid('helper')]?.trigger, '');
});

test('token check accepts the right bearer and rejects everything else', () => {
  const token = 'tok-abc123';
  const stored = hashAgentChannelToken(token);
  assert.ok(verifyAgentChannelToken(`Bearer ${token}`, stored));
  assert.ok(verifyAgentChannelToken(`bearer ${token}`, stored));
  assert.ok(!verifyAgentChannelToken(`Bearer ${token}x`, stored));
  assert.ok(!verifyAgentChannelToken(token, stored));
  assert.ok(!verifyAgentChannelToken(undefined, stored));
  assert.ok(!verifyAgentChannelToken(`Bearer ${token}`, undefined));
  // A raw token stored by mistake, or a truncated hash, never matches: the
  // length check runs before timingSafeEqual instead of letting it throw.
  assert.ok(!verifyAgentChannelToken(`Bearer ${token}`, token));
  assert.ok(!verifyAgentChannelToken(`Bearer ${token}`, stored.slice(0, 10)));
});

test('turn cap setting falls back to the default', () => {
  assert.equal(parseTurnCap(undefined), AGENT_CHANNEL_DEFAULT_CAP);
  assert.equal(parseTurnCap('abc'), AGENT_CHANNEL_DEFAULT_CAP);
  assert.equal(parseTurnCap('0'), AGENT_CHANNEL_DEFAULT_CAP);
  assert.equal(parseTurnCap('5'), 5);
});

test('ingest is idempotent per key and tags the caller honestly', () => {
  const { ch, dispatched } = makeChannel();
  const jid = agentChannelJid('helper', 't1');
  const a = ch.ingest(jid, 'hello', undefined, 'key-1');
  const b = ch.ingest(jid, 'hello', undefined, 'key-1');
  assert.equal(a.status, 'accepted');
  assert.equal(b.status, 'duplicate');
  assert.equal(
    a.status === 'accepted' && b.status === 'duplicate' && a.id,
    b.id,
  );
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].sender_name, AGENT_CHANNEL_SENDER);

  // Same key on another thread is a different message.
  const c = ch.ingest(
    agentChannelJid('helper', 't2'),
    'hello',
    undefined,
    'key-1',
  );
  assert.equal(c.status, 'accepted');
  assert.equal(dispatched.length, 2);
});

test('per-thread cap refuses past the limit, other threads unaffected', () => {
  const { ch, dispatched } = makeChannel(2);
  const jid = agentChannelJid('helper', 't1');
  assert.equal(ch.ingest(jid, 'one', undefined, 'k1').status, 'accepted');
  assert.equal(ch.ingest(jid, 'two', undefined, 'k2').status, 'accepted');
  const third = ch.ingest(jid, 'three', undefined, 'k3');
  assert.equal(third.status, 'rate_limited');
  assert.ok(third.status === 'rate_limited' && third.retryAfterSec > 0);
  // A retry of an accepted message is still a duplicate, not a cap hit.
  assert.equal(ch.ingest(jid, 'one', undefined, 'k1').status, 'duplicate');
  assert.equal(
    ch.ingest(agentChannelJid('helper', 't2'), 'x', undefined, 'k1').status,
    'accepted',
  );
  assert.equal(dispatched.length, 3);
});

test('sendMessage persists outbound and resolves the armed waiter', async () => {
  const { ch, rows } = makeChannel();
  const jid = agentChannelJid('helper', 't1');
  const r = ch.ingest(jid, 'hi', undefined, 'k1');
  assert.equal(r.status, 'accepted');
  if (r.status !== 'accepted') return;
  const wait = ch.waitForReply(jid, r.id, 5000);
  ch.turnStarted(jid, r.id);
  await ch.sendMessage(jid, 'hello back');
  ch.turnEnded(jid, r.id);
  assert.deepEqual(await wait, { status: 'reply', text: 'hello back' });
  const out = rows.find((m) => m.fromMe);
  assert.equal(out?.content, 'hello back');
  assert.equal(out?.sender_name, 'Helper');
});

test('a reply to an earlier queued turn does not resolve a later waiter', async () => {
  const { ch } = makeChannel();
  const jid = agentChannelJid('helper', 't1');
  const first = ch.ingest(jid, 'first', undefined, 'k1');
  const second = ch.ingest(jid, 'second', undefined, 'k2');
  if (first.status !== 'accepted' || second.status !== 'accepted')
    throw new Error('ingest failed');
  const wait = ch.waitForReply(jid, second.id, 5000);
  ch.turnStarted(jid, first.id);
  await ch.sendMessage(jid, 'reply to first');
  ch.turnEnded(jid, first.id);
  ch.turnStarted(jid, second.id);
  await ch.sendMessage(jid, 'reply to second');
  ch.turnEnded(jid, second.id);
  assert.deepEqual(await wait, { status: 'reply', text: 'reply to second' });
});

test('waits end cleanly: no reply, timeout, abort, disconnect', async () => {
  const { ch } = makeChannel(10);
  const jid = agentChannelJid('helper', 't1');
  const ids = ['k1', 'k2', 'k3', 'k4'].map((k) => {
    const r = ch.ingest(jid, k, undefined, k);
    if (r.status !== 'accepted') throw new Error('ingest failed');
    return r.id;
  });

  const interrupted = ch.waitForReply(jid, ids[0], 5000);
  ch.turnStarted(jid, ids[0]);
  ch.turnEnded(jid, ids[0]);
  assert.deepEqual(await interrupted, { status: 'no_reply' });

  assert.deepEqual(await ch.waitForReply(jid, ids[1], 10), {
    status: 'timeout',
  });

  const abort = new AbortController();
  const aborted = ch.waitForReply(jid, ids[2], 5000, abort.signal);
  abort.abort();
  assert.deepEqual(await aborted, { status: 'no_reply' });

  const restart = ch.waitForReply(jid, ids[3], 5000);
  await ch.disconnect();
  assert.deepEqual(await restart, { status: 'no_reply' });
});

test('turn hooks ignore jids the channel does not own', async () => {
  const { ch } = makeChannel();
  const jid = agentChannelJid('helper', 't1');
  const r = ch.ingest(jid, 'hi', undefined, 'k1');
  if (r.status !== 'accepted') throw new Error('ingest failed');
  const wait = ch.waitForReply(jid, r.id, 50);
  ch.turnStarted('web:helper:t1', r.id);
  ch.turnEnded('web:helper:t1', r.id);
  assert.deepEqual(await wait, { status: 'timeout' });
});
