import { createHash, timingSafeEqual } from 'node:crypto';

import { webBroker } from '../server/broker.js';
import {
  Channel,
  NewMessage,
  OnChatMetadata,
  OnInboundMessage,
  RegisteredAgent,
} from '../types.js';

// The agent channel: another AI agent (the caller) converses with a bound
// BearClaw agent over token-gated HTTP. Its name is a placeholder; every name
// derived below (jid prefix, route prefix, registry token, settings keys, CLI
// command) comes from this one constant, so a rename is a one-line change.
export const AGENT_CHANNEL = 'peer';

export const AGENT_CHANNEL_JID_PREFIX = `${AGENT_CHANNEL}:`;
export const AGENT_CHANNEL_ROUTE_PREFIX = `/api/${AGENT_CHANNEL}`;
// SHA-256 of the bearer token. Internal (bearclaw.*) so it never reaches
// process.env or the settings listing.
export const AGENT_CHANNEL_TOKEN_KEY = `bearclaw.${AGENT_CHANNEL}.token_hash`;
// Max inbound turns per thread per rolling hour. Read on every request.
export const AGENT_CHANNEL_CAP_KEY = `${AGENT_CHANNEL.toUpperCase()}_TURNS_PER_HOUR`;
export const AGENT_CHANNEL_DEFAULT_CAP = 30;
// Fixed and honest: the caller is neither the owner nor this agent.
export const AGENT_CHANNEL_SENDER = 'External agent';

const ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export function isAgentChannelJid(jid: string): boolean {
  return jid.startsWith(AGENT_CHANNEL_JID_PREFIX);
}

export function agentChannelJid(folder: string, threadId?: string): string {
  return threadId === undefined
    ? `${AGENT_CHANNEL_JID_PREFIX}${folder}`
    : `${AGENT_CHANNEL_JID_PREFIX}${folder}:${threadId}`;
}

export function parseAgentChannelJid(
  jid: string,
): { folder: string; threadId?: string } | null {
  if (!isAgentChannelJid(jid)) return null;
  const rest = jid.slice(AGENT_CHANNEL_JID_PREFIX.length);
  const colon = rest.indexOf(':');
  if (colon === -1) return rest ? { folder: rest } : null;
  const folder = rest.slice(0, colon);
  const threadId = rest.slice(colon + 1);
  if (!folder || !threadId) return null;
  return { folder, threadId };
}

export function isValidId(s: unknown): s is string {
  return typeof s === 'string' && ID_PATTERN.test(s);
}

export function hashAgentChannelToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// Constant-time check of an `Authorization: Bearer <token>` header against the
// stored hash. Both sides are fixed-length hex digests, so the compare never
// short-circuits on content.
export function verifyAgentChannelToken(
  header: string | undefined,
  storedHash: string | undefined,
): boolean {
  if (!header || !storedHash) return false;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!m) return false;
  const presented = Buffer.from(hashAgentChannelToken(m[1]), 'utf-8');
  const stored = Buffer.from(storedHash, 'utf-8');
  if (presented.length !== stored.length) return false;
  return timingSafeEqual(presented, stored);
}

export function parseTurnCap(raw: string | undefined): number {
  const n = raw === undefined ? NaN : parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : AGENT_CHANNEL_DEFAULT_CAP;
}

export type IngestResult =
  | { status: 'accepted'; id: string }
  | { status: 'duplicate'; id: string }
  | { status: 'rate_limited'; retryAfterSec: number };

export type WaitResult =
  | { status: 'reply'; text: string }
  | { status: 'no_reply' }
  | { status: 'timeout' };

interface Waiter {
  jid: string;
  armed: boolean;
  resolve: (r: WaitResult) => void;
}

interface AgentChannelOpts {
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  registeredAgents: () => Record<string, RegisteredAgent>;
  onOutbound?: (msg: NewMessage) => void;
  // Persistence lookups, injected so the channel stays testable without a DB.
  hasMessage: (id: string) => boolean;
  inboundSince: (jid: string, sinceIso: string) => NewMessage[];
  turnCap: () => number;
}

const HOUR_MS = 60 * 60 * 1000;

export class AgentChannel implements Channel {
  name = AGENT_CHANNEL;

  private opts: AgentChannelOpts;
  private connected = false;
  private nextId = 1;
  private idTag = Math.random().toString(36).slice(2, 8);
  // Keyed by inbound message id. A waiter is armed once its own turn starts,
  // so a reply to an earlier queued message cannot resolve it.
  private waiters = new Map<string, Waiter>();
  private activeTurn = new Map<string, string>();

  constructor(opts: AgentChannelOpts) {
    this.opts = opts;
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  ownsJid(jid: string): boolean {
    return isAgentChannelJid(jid);
  }

  isConnected(): boolean {
    return this.connected;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    for (const id of [...this.waiters.keys()])
      this.settle(id, { status: 'no_reply' });
  }

  private agentName(jid: string): string {
    const parsed = parseAgentChannelJid(jid);
    const folder = parsed?.folder ?? jid;
    return (
      this.opts.registeredAgents()[agentChannelJid(folder)]?.name || folder
    );
  }

  async sendMessage(jid: string, text: string): Promise<void> {
    const id = this.nextId++;
    const ts = Date.now();
    this.opts.onOutbound?.({
      id: `${AGENT_CHANNEL}-out-${this.idTag}-${id}`,
      chat_jid: jid,
      sender: jid,
      sender_name: this.agentName(jid),
      content: text,
      timestamp: new Date(ts).toISOString(),
    });
    webBroker.publish(jid, { type: 'message', jid, id, text, ts });
    for (const [msgId, w] of this.waiters) {
      if (w.jid === jid && w.armed)
        this.settle(msgId, { status: 'reply', text });
    }
  }

  async setTyping(jid: string, isTyping: boolean): Promise<void> {
    webBroker.publish(jid, { type: 'typing', jid, isTyping });
  }

  async setActivity(jid: string, label: string | null): Promise<void> {
    webBroker.publish(jid, { type: 'activity', jid, label });
  }

  // Inbound, from the HTTP route. The idempotency key maps to a deterministic
  // message id, so a retried POST finds its own row and is not dispatched
  // again, across restarts too.
  ingest(
    jid: string,
    text: string,
    senderName = AGENT_CHANNEL_SENDER,
    idempotencyKey?: string,
  ): IngestResult {
    const id = idempotencyKey
      ? `${AGENT_CHANNEL}-in-${hashAgentChannelToken(`${jid}\0${idempotencyKey}`).slice(0, 32)}`
      : `${AGENT_CHANNEL}-in-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    if (this.opts.hasMessage(id)) return { status: 'duplicate', id };

    const now = Date.now();
    const recent = this.opts.inboundSince(
      jid,
      new Date(now - HOUR_MS).toISOString(),
    );
    if (recent.length >= this.opts.turnCap()) {
      const oldest = Date.parse(recent[0].timestamp);
      const retryAfterSec = Math.max(
        1,
        Math.ceil((oldest + HOUR_MS - now) / 1000),
      );
      return { status: 'rate_limited', retryAfterSec };
    }

    const timestamp = new Date(now).toISOString();
    const parsed = parseAgentChannelJid(jid);
    this.opts.onChatMetadata(jid, timestamp, parsed?.folder);
    this.opts.onMessage(jid, {
      id,
      chat_jid: jid,
      sender: jid,
      sender_name: senderName,
      content: text,
      timestamp,
    });
    return { status: 'accepted', id };
  }

  // Resolves with the next reply sent on `jid` during the turn for `msgId`,
  // `no_reply` when that turn ends without one, or `timeout`. Never hangs.
  waitForReply(
    jid: string,
    msgId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WaitResult> {
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.settle(msgId, { status: 'timeout' }),
        timeoutMs,
      );
      const onAbort = () => this.settle(msgId, { status: 'no_reply' });
      this.waiters.set(msgId, {
        jid,
        armed: this.activeTurn.get(jid) === msgId,
        resolve: (r) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve(r);
        },
      });
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort);
    });
  }

  turnStarted(jid: string, msgId: string): void {
    if (!this.ownsJid(jid)) return;
    this.activeTurn.set(jid, msgId);
    const w = this.waiters.get(msgId);
    if (w) w.armed = true;
  }

  turnEnded(jid: string, msgId: string): void {
    if (!this.ownsJid(jid)) return;
    if (this.activeTurn.get(jid) === msgId) this.activeTurn.delete(jid);
    this.settle(msgId, { status: 'no_reply' });
  }

  private settle(msgId: string, result: WaitResult): void {
    const w = this.waiters.get(msgId);
    if (!w) return;
    this.waiters.delete(msgId);
    w.resolve(result);
  }
}
