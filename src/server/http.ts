import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';

import { listSessions } from '@anthropic-ai/claude-agent-sdk';

import {
  ASSISTANT_NAME,
  BEARCLAW_HOME,
  CACHE_DIR,
  DATA_DIR,
  DISPLAY_NAME,
  EMAIL_DEFAULT_INTERVAL,
  MAIN_AGENT_FOLDER,
  VAR_DIR,
  agentVarDir,
} from '../config.js';
import { logger } from '../logger.js';
import {
  webBroker,
  type WebOutboundEvent,
  type WorkflowStreamEvent,
} from './broker.js';
import {
  getRun,
  getTriggerRow,
  getWait,
  getWorkflowRow,
  listOpenWaits,
  listRunEvents,
  listRuns,
  listSteps,
  listWaitsForRun,
  listWorkflowRows,
  setWorkflowEnabled,
  updateTriggerRow,
} from '../workflows/db.js';
import { cancelRun, forkRun, resolveWait } from '../workflows/engine.js';
import { WorkflowValidationError } from '../workflows/schema.js';
import { deleteWorkflow, saveWorkflowDefinition } from '../workflows/store.js';
import {
  createTrigger,
  deleteTrigger,
  findWebhookTrigger,
  fireTrigger,
  listTriggers,
  runManually,
  setTriggerEnabled,
} from '../workflows/triggers.js';
import {
  authenticate,
  handleLogin,
  handleLogout,
  initAuth,
  issueSession,
  verifyActionToken,
} from './auth.js';
import {
  buildSetupStatus,
  validateNewPassword,
  passwordRouteOpen,
  validateSettingKey,
} from './setup.js';
import {
  deleteSetting,
  getSetting,
  isOnboarded,
  isSecretKey,
  listSettings,
  setOnboarded,
  setPassword,
  setSetting,
} from '../store/settings.js';
import { deleteMcpServer, listMcpServers, putMcpServer } from '../store/mcp.js';
import { loadParsedTranscript } from '../agent/runner.js';
import { commands as slashCommands } from '../commands/registry.js';
import {
  archiveWebSession,
  clearWebSessionTitleManualFlag,
  createWebSession,
  deleteWebSession,
  getAllChats,
  getMessagesByJid,
  getWebSession,
  listWebSessions,
  pinWebSession,
  renameWebSession,
} from '../db.js';
import { generateAndPersistTitle } from '../agent/title-gen.js';
import { randomUUID } from 'node:crypto';
import { transcribeAudio } from '../media/transcribe.js';
import type { WebChannel } from '../channels/web.js';
import {
  AGENT_CHANNEL_ROUTE_PREFIX,
  AGENT_CHANNEL_SENDER,
  AGENT_CHANNEL_TOKEN_KEY,
  agentChannelJid,
  isAgentChannelJid,
  isValidId,
  verifyAgentChannelToken,
  type AgentChannel,
} from '../channels/agent-channel.js';
import {
  addSkillSource,
  agentFolderExists,
  createAgentFolder,
  deleteAgentFolderDir,
  getAllSkillSources,
  getAvailableChannels,
  getAvailableSkillsForSource,
  getInstalledSkills,
  getRecentEvents,
  installSkill,
  listAgentFolders,
  normalizeChannelJid,
  runHealthChecks,
  syncInstalledSkills,
  uninstallSkill,
  type AgentEntryPatch,
} from '../admin/data.js';
import {
  deleteSkillFile,
  getSkillFile,
  listSkillFiles,
  putSkillFile,
} from '../store/skills.js';
import { configDbPath } from '../store/config-db.js';
import { getWorkflowDefinition } from '../store/workflows.js';
import {
  ContextFileNotFound,
  createContextFile,
  deleteContextFile,
  listContextFiles,
  readContextFile,
  writeContextFile,
  type ContextScope,
} from '../store/context.js';
import type { RegisteredAgent } from '../types.js';

export interface HttpServerOpts {
  webChannel: WebChannel;
  // Null when no agent-channel token is configured; its routes then refuse.
  agentChannel: AgentChannel | null;
  registeredAgents: () => Record<string, RegisteredAgent>;
  registerWebAgent: (folder: string) => void;
  // Re-read the registry from the config database, for routes that change the
  // `agents` table behind the router's back (deleting a folder).
  reloadRegistry: () => void;
  // Admin-driven mutations. Each callback persists the registry to the config
  // database and updates the in-memory router map.
  addRegisteredAgent: (jid: string, agent: RegisteredAgent) => void;
  updateRegisteredAgent: (
    jid: string,
    patch: AgentEntryPatch,
  ) => RegisteredAgent | null;
  removeRegisteredAgent: (jid: string) => void;
  removeRegisteredAgentsByFolder: (folder: string) => string[];
  setAgentDisplayName: (folder: string, name: string) => string[];
  getAgentModel: (folder: string) => string | undefined;
  setAgentModel: (folder: string, model: string) => void;
  getAgentEffort: (folder: string) => string | undefined;
  setAgentEffort: (folder: string, effort: string) => void;
  defaultModel: string;
  defaultEffort: string;
}

const DEFAULT_PORT = parseInt(process.env.BEARCLAW_HTTP_PORT || '7878', 10);
const HOST = process.env.BEARCLAW_HTTP_HOST || '127.0.0.1';

type Handler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  opts: HttpServerOpts,
) => Promise<void> | void;

interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
}

const routes: Route[] = [];

function add(method: string, pattern: RegExp, handler: Handler): void {
  routes.push({ method, pattern, handler });
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function notFound(res: http.ServerResponse): void {
  res.writeHead(404);
  res.end('not found');
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf-8');
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

const UPLOAD_MAX_BYTES = 60 * 1024 * 1024; // 60 MB after base64-decode

async function readRawBody(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    total += (c as Buffer).length;
    if (total > maxBytes) {
      return null;
    }
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

// ─── Auth routes (public) ──────────────────────────────────────────────────

add('POST', /^\/api\/auth\/login$/, async (req, res) => {
  const body = (await readBody(req)) as { password?: string };
  const result = handleLogin(req, res, body);
  if (!result.ok) return json(res, 401, { ok: false, error: result.error });
  json(res, 200, { ok: true });
});

add('POST', /^\/api\/auth\/logout$/, async (_req, res) => {
  handleLogout(_req, res);
  json(res, 200, { ok: true });
});

add('GET', /^\/api\/auth\/me$/, (req, res) => {
  const ctx = authenticate(req);
  // /me always returns 200; only `authed` flag tells the client.
  json(res, 200, { authed: ctx.authed });
});

// ─── First-run setup ────────────────────────────────────────────────────────

// Public. Booleans only — never a secret value.
add('GET', /^\/api\/setup\/status$/, (_req, res) => {
  json(res, 200, buildSetupStatus());
});

// Public, but only for an install that has no password at all: this is the
// one door into a brand-new install, and it closes for good once a password
// exists. An install with a password but unfinished onboarding logs in first.
add('POST', /^\/api\/setup\/password$/, async (req, res) => {
  if (!passwordRouteOpen()) return notFound(res);
  const body = (await readBody(req)) as { password?: string };
  const problem = validateNewPassword(body.password);
  if (problem) return json(res, 400, { error: problem });
  setPassword(body.password as string);
  issueSession(req, res);
  json(res, 200, { ok: true });
});

// Authed. Import-time constants only pick up settings on boot, so the wizard
// finishes by restarting the process; launchd brings it straight back.
add('POST', /^\/api\/setup\/complete$/, (_req, res) => {
  setOnboarded();
  json(res, 200, { ok: true, restarting: true });
  scheduleRestart();
});

add('POST', /^\/api\/admin\/restart$/, (_req, res) => {
  json(res, 200, { ok: true, restarting: true });
  scheduleRestart();
});

function scheduleRestart(): void {
  logger.info('Restart requested from the web UI — exiting');
  setTimeout(() => process.exit(0), 300).unref();
}

// ─── Admin routes ───────────────────────────────────────────────────────────

add('GET', /^\/api\/admin\/settings$/, (_req, res) => {
  const settings = listSettings({ redact: true }).map((r) => ({
    key: r.key,
    value: r.value,
    secret: r.secret,
    updatedAt: r.updated_at,
  }));
  json(res, 200, { settings });
});

// Batch write: a null value deletes the key. `secret` names keys that must be
// stored redacted even when the name does not look like a credential.
add('PUT', /^\/api\/admin\/settings$/, async (req, res) => {
  const body = (await readBody(req)) as {
    values?: Record<string, string | null>;
    secret?: string[];
  };
  const values = body.values;
  if (!values || typeof values !== 'object')
    return json(res, 400, { error: 'missing values' });
  const forceSecret = new Set(body.secret ?? []);
  for (const key of Object.keys(values)) {
    const problem = validateSettingKey(key);
    if (problem) return json(res, 400, { error: problem });
  }
  const changed: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (value === null) {
      if (deleteSetting(key)) changed.push(key);
      continue;
    }
    if (typeof value !== 'string')
      return json(res, 400, { error: `value for ${key} must be a string` });
    setSetting(key, value, {
      secret: forceSecret.has(key) || isSecretKey(key),
    });
    changed.push(key);
  }
  json(res, 200, { ok: true, changed, restartRequired: true });
});

add('GET', /^\/api\/admin\/mcp$/, (_req, res) => {
  json(res, 200, { servers: listMcpServers() });
});

add('PUT', /^\/api\/admin\/mcp$/, async (req, res) => {
  const body = (await readBody(req)) as {
    name?: string;
    config?: unknown;
    enabled?: boolean;
  };
  const name = (body.name || '').trim();
  if (!name) return json(res, 400, { error: 'missing name' });
  const config = body.config;
  if (!config || typeof config !== 'object' || Array.isArray(config))
    return json(res, 400, { error: 'config must be an object' });
  const server = putMcpServer(name, config as Record<string, unknown>, {
    enabled: body.enabled,
  });
  json(res, 200, { ok: true, server, restartRequired: true });
});

add('DELETE', /^\/api\/admin\/mcp$/, (_req, res, url) => {
  const name = (url.searchParams.get('name') || '').trim();
  if (!name) return json(res, 400, { error: 'missing name' });
  if (!deleteMcpServer(name))
    return json(res, 404, { error: 'unknown server' });
  json(res, 200, { ok: true, restartRequired: true });
});

add('GET', /^\/api\/admin\/skills$/, (_req, res) => {
  json(res, 200, { skills: getInstalledSkills() });
});

add('GET', /^\/api\/admin\/skills\/sources$/, (_req, res) => {
  json(res, 200, { sources: getAllSkillSources() });
});

add('GET', /^\/api\/admin\/skills\/available$/, (_req, res, url) => {
  const source = url.searchParams.get('source') || '';
  json(res, 200, { skills: getAvailableSkillsForSource(source) });
});

add('POST', /^\/api\/admin\/skills\/install$/, async (req, res) => {
  const body = (await readBody(req)) as { sourcePath?: string; name?: string };
  if (!body.sourcePath || !body.name)
    return json(res, 400, { error: 'missing fields' });
  try {
    installSkill(body.sourcePath, body.name);
    json(res, 200, { ok: true });
  } catch (err) {
    json(res, 400, { error: String(err) });
  }
});

add('POST', /^\/api\/admin\/skills\/uninstall$/, async (req, res) => {
  const body = (await readBody(req)) as { name?: string };
  if (!body.name) return json(res, 400, { error: 'missing name' });
  uninstallSkill(body.name);
  json(res, 200, { ok: true });
});

add('POST', /^\/api\/admin\/skills\/sync$/, async (_req, res) => {
  json(res, 200, syncInstalledSkills());
});

add('POST', /^\/api\/admin\/skills\/sources$/, async (req, res) => {
  const body = (await readBody(req)) as { dir?: string };
  if (!body.dir) return json(res, 400, { error: 'missing dir' });
  addSkillSource(body.dir);
  json(res, 200, { ok: true });
});

const MAX_SKILL_FILE_BYTES = 1024 * 1024;

function parseSkillFileQuery(
  url: URL,
): { name: string; relpath: string } | null {
  const name = url.searchParams.get('name') || '';
  const relpath = url.searchParams.get('path') || '';
  if (!name || !relpath) return null;
  return { name, relpath };
}

add('GET', /^\/api\/admin\/skills\/files$/, (_req, res, url) => {
  const name = url.searchParams.get('name') || '';
  if (!name) return json(res, 400, { error: 'missing name' });
  json(res, 200, { name, files: listSkillFiles(name) });
});

add('GET', /^\/api\/admin\/skills\/file$/, (_req, res, url) => {
  const q = parseSkillFileQuery(url);
  if (!q) return json(res, 400, { error: 'missing fields' });
  const file = getSkillFile(q.name, q.relpath);
  if (!file) return json(res, 404, { error: 'file not found' });
  // Only text comes back as content; anything large or non-utf8 is flagged so
  // the editor refuses to mangle it.
  const text =
    file.content.length <= MAX_SKILL_FILE_BYTES
      ? file.content.toString('utf-8')
      : null;
  const binary =
    text === null || !Buffer.from(text, 'utf-8').equals(file.content);
  json(res, 200, {
    name: q.name,
    path: q.relpath,
    mode: file.mode,
    size: file.content.length,
    updatedAt: file.updatedAt,
    binary,
    content: binary ? '' : text,
  });
});

add('PUT', /^\/api\/admin\/skills\/file$/, async (req, res) => {
  const body = (await readBody(req)) as {
    name?: string;
    path?: string;
    content?: string;
  };
  if (!body.name || !body.path || typeof body.content !== 'string')
    return json(res, 400, { error: 'missing fields' });
  try {
    const meta = putSkillFile(body.name, body.path, body.content);
    json(res, 200, { ok: true, ...meta });
  } catch (err) {
    json(res, 400, { error: String(err) });
  }
});

add('DELETE', /^\/api\/admin\/skills\/file$/, (_req, res, url) => {
  const q = parseSkillFileQuery(url);
  if (!q) return json(res, 400, { error: 'missing fields' });
  try {
    deleteSkillFile(q.name, q.relpath);
    json(res, 200, { ok: true });
  } catch (err) {
    json(res, 400, { error: String(err) });
  }
});

add('GET', /^\/api\/admin\/events$/, (_req, res, url) => {
  const limit = parseInt(url.searchParams.get('limit') || '200', 10);
  json(res, 200, { events: getRecentEvents(limit) });
});

add('GET', /^\/api\/admin\/agents$/, (_req, res, _url, opts) => {
  const regs = opts.registeredAgents();
  const agents = Object.entries(regs).map(([jid, a]) => ({ ...a, jid }));
  json(res, 200, { agents });
});

add('GET', /^\/api\/admin\/agents\/channels$/, (_req, res) => {
  json(res, 200, { channels: getAvailableChannels() });
});

add('GET', /^\/api\/admin\/agents\/folders$/, (_req, res) => {
  json(res, 200, { folders: listAgentFolders() });
});

interface CreateAgentBody {
  folder?: string;
  name?: string;
  templateFolder?: string;
}

add('POST', /^\/api\/admin\/agents$/, async (req, res, _url, opts) => {
  const body = (await readBody(req)) as CreateAgentBody;
  const folder = (body.folder || '').trim();
  const name = (body.name || '').trim() || folder;
  if (!folder) return json(res, 400, { error: 'missing folder' });
  if (agentFolderExists(folder)) {
    return json(res, 409, { error: 'folder already exists' });
  }
  try {
    createAgentFolder({
      folder,
      displayName: name,
      templateFolder: body.templateFolder,
    });
  } catch (err) {
    return json(res, 400, { error: String(err) });
  }
  // Every new agent gets a web channel so it's immediately reachable in the
  // web UI. Other channels are wired afterward via "+ Channel". Web threads
  // route by folder, never by trigger — keep the trigger empty here.
  const wiredJid = `web:${folder}`;
  opts.addRegisteredAgent(wiredJid, {
    name,
    folder,
    trigger: '',
    added_at: new Date().toISOString(),
  });
  json(res, 201, { ok: true, folder, wiredJid });
});

interface WireAgentBody {
  folder?: string;
  jid?: string;
  name?: string;
  trigger?: string;
  primary?: boolean;
  // email channel only
  address?: string;
  interval?: string;
}

add('POST', /^\/api\/admin\/agents\/wire$/, async (req, res, _url, opts) => {
  const body = (await readBody(req)) as WireAgentBody;
  const folder = (body.folder || '').trim();
  const jid = normalizeChannelJid(body.jid || '');
  if (!folder || !jid) {
    return json(res, 400, { error: 'missing folder or invalid jid' });
  }
  if (!agentFolderExists(folder)) {
    return json(res, 400, { error: 'unknown agent folder' });
  }
  const existing = opts.registeredAgents()[jid];
  if (existing) {
    return json(res, 409, { error: `jid already wired to ${existing.folder}` });
  }
  const sibling = Object.values(opts.registeredAgents()).find(
    (a) => a.folder === folder,
  );
  const name = (body.name || '').trim() || sibling?.name || folder;
  // Web and agent-channel threads route by folder, never by trigger — force
  // it empty regardless of what the caller sent.
  const trigger =
    jid.startsWith('web:') || isAgentChannelJid(jid)
      ? ''
      : typeof body.trigger === 'string'
        ? body.trigger
        : (sibling?.trigger ?? '');
  const agent: RegisteredAgent = {
    name,
    folder,
    trigger,
    added_at: new Date().toISOString(),
    ...(body.primary ? { primary: true } : {}),
  };
  if (jid.startsWith('email:')) {
    const address = (body.address || '').trim();
    if (!address) return json(res, 400, { error: 'missing address' });
    agent.trigger = '';
    agent.email = {
      address,
      interval: (body.interval || '').trim() || EMAIL_DEFAULT_INTERVAL,
    };
  }
  opts.addRegisteredAgent(jid, agent);
  json(res, 201, { ok: true, jid, agent });
});

add('PATCH', /^\/api\/admin\/agents\/by-jid$/, async (req, res, _url, opts) => {
  const body = (await readBody(req)) as {
    jid?: string;
    name?: string;
    trigger?: string;
    primary?: boolean;
  };
  const jid = (body.jid || '').trim();
  if (!jid) return json(res, 400, { error: 'missing jid' });
  if (!opts.registeredAgents()[jid]) {
    return json(res, 404, { error: 'unknown jid' });
  }
  const next = opts.updateRegisteredAgent(jid, {
    name: body.name,
    trigger: body.trigger,
    primary: body.primary,
  });
  if (!next) return json(res, 404, { error: 'unknown jid' });
  json(res, 200, { ok: true, jid, agent: next });
});

add(
  'PATCH',
  /^\/api\/admin\/agents\/by-folder$/,
  async (req, res, _url, opts) => {
    const body = (await readBody(req)) as { folder?: string; name?: string };
    const folder = (body.folder || '').trim();
    const name = (body.name || '').trim();
    if (!folder || !name) {
      return json(res, 400, { error: 'missing folder or name' });
    }
    const updated = opts.setAgentDisplayName(folder, name);
    if (updated.length === 0) {
      return json(res, 404, { error: 'unknown agent folder' });
    }
    json(res, 200, { ok: true, folder, name, updated });
  },
);

add('DELETE', /^\/api\/admin\/agents\/by-jid$/, async (req, res, url, opts) => {
  const jid = (url.searchParams.get('jid') || '').trim();
  if (!jid) return json(res, 400, { error: 'missing jid' });
  if (!opts.registeredAgents()[jid]) {
    return json(res, 404, { error: 'unknown jid' });
  }
  opts.removeRegisteredAgent(jid);
  json(res, 200, { ok: true });
});

add(
  'DELETE',
  /^\/api\/admin\/agents\/by-folder$/,
  async (req, res, url, opts) => {
    const folder = (url.searchParams.get('folder') || '').trim();
    const deleteFiles = url.searchParams.get('deleteFiles') === '1';
    const deleteVar = url.searchParams.get('deleteVar') === '1';
    if (!folder) return json(res, 400, { error: 'missing folder' });
    if (folder === MAIN_AGENT_FOLDER) {
      return json(res, 400, { error: 'cannot delete main agent' });
    }
    const removed = opts.removeRegisteredAgentsByFolder(folder);
    let filesDeleted = false;
    if (deleteFiles) {
      try {
        deleteAgentFolderDir(folder, { includeVar: deleteVar });
        opts.reloadRegistry();
        filesDeleted = true;
      } catch (err) {
        return json(res, 200, {
          ok: true,
          unwired: removed,
          filesDeleted: false,
          fileError: String(err),
        });
      }
    }
    json(res, 200, {
      ok: true,
      unwired: removed,
      filesDeleted,
      folderPath: agentVarDir(folder),
    });
  },
);

add('GET', /^\/api\/admin\/health$/, (_req, res) => {
  json(res, 200, { checks: runHealthChecks() });
});

add('GET', /^\/api\/admin\/context$/, (_req, res) => {
  json(res, 200, listContextFiles());
});

function parseContextQuery(url: URL): {
  scope: ContextScope;
  folder: string | null;
  name: string;
} | null {
  const scope = url.searchParams.get('scope');
  const name = url.searchParams.get('name') || '';
  const folder = url.searchParams.get('folder');
  if (scope !== 'shared' && scope !== 'agent') return null;
  if (!name) return null;
  return { scope, folder: scope === 'agent' ? folder : null, name };
}

// A row that does not exist is a 404, not a bad request: the setup wizard
// asks for USER.md and friends before anything has written them.
function contextError(res: http.ServerResponse, err: unknown): void {
  if (err instanceof ContextFileNotFound)
    return json(res, 404, { error: 'file not found' });
  json(res, 400, { error: String(err) });
}

add('GET', /^\/api\/admin\/context\/file$/, (_req, res, url) => {
  const q = parseContextQuery(url);
  if (!q) return json(res, 400, { error: 'missing fields' });
  try {
    json(res, 200, {
      scope: q.scope,
      folder: q.folder,
      name: q.name,
      ...readContextFile(q.scope, q.folder, q.name),
    });
  } catch (err) {
    contextError(res, err);
  }
});

add('POST', /^\/api\/admin\/context\/file$/, async (req, res, url) => {
  const q = parseContextQuery(url);
  if (!q) return json(res, 400, { error: 'missing fields' });
  const body = (await readBody(req)) as { content?: string };
  const content = typeof body.content === 'string' ? body.content : '';
  try {
    const meta = createContextFile(q.scope, q.folder, q.name, content);
    json(res, 201, { ok: true, ...meta });
  } catch (err) {
    json(res, 400, { error: String(err) });
  }
});

add('DELETE', /^\/api\/admin\/context\/file$/, (_req, res, url) => {
  const q = parseContextQuery(url);
  if (!q) return json(res, 400, { error: 'missing fields' });
  try {
    deleteContextFile(q.scope, q.folder, q.name);
    json(res, 200, { ok: true });
  } catch (err) {
    contextError(res, err);
  }
});

add('PUT', /^\/api\/admin\/context\/file$/, async (req, res, url) => {
  const q = parseContextQuery(url);
  if (!q) return json(res, 400, { error: 'missing fields' });
  const body = (await readBody(req)) as { content?: string };
  if (typeof body.content !== 'string')
    return json(res, 400, { error: 'missing content' });
  try {
    const meta = writeContextFile(q.scope, q.folder, q.name, body.content);
    json(res, 200, { ok: true, ...meta });
  } catch (err) {
    json(res, 400, { error: String(err) });
  }
});

// Where this install lives. Configuration values are their own resource, at
// /api/admin/settings, so nothing here can leak one.
add('GET', /^\/api\/admin\/config$/, (_req, res) => {
  json(res, 200, {
    home: BEARCLAW_HOME,
    configDb: configDbPath(),
    varDir: VAR_DIR,
    cacheDir: CACHE_DIR,
    onboarded: isOnboarded(),
  });
});

// ─── User routes ────────────────────────────────────────────────────────────

add('GET', /^\/api\/user\/agents$/, (_req, res, _url, opts) => {
  const regs = opts.registeredAgents();
  // Surface unique agent folders that are reachable via the web channel
  // (registered as web:<folder> below) plus any other folder so the user
  // can pick a target and have it auto-registered.
  const byFolder = new Map<string, RegisteredAgent & { jid: string }>();
  for (const [jid, agent] of Object.entries(regs)) {
    if (!byFolder.has(agent.folder))
      byFolder.set(agent.folder, { ...agent, jid });
  }
  json(res, 200, {
    agents: [...byFolder.values()].map((a) => ({
      folder: a.folder,
      name: a.name,
      trigger: a.trigger,
      webJid: `web:${a.folder}`,
      model: opts.getAgentModel(a.folder) || opts.defaultModel,
      effort: opts.getAgentEffort(a.folder) || opts.defaultEffort,
    })),
    main: MAIN_AGENT_FOLDER,
    defaults: { model: opts.defaultModel, effort: opts.defaultEffort },
  });
});

add('PATCH', /^\/api\/user\/agents\/([^/]+)$/, async (req, res, _url, opts) => {
  const m = _url.pathname.match(/^\/api\/user\/agents\/([^/]+)$/);
  const folder = m ? decodeURIComponent(m[1]) : '';
  if (!folder) return json(res, 400, { error: 'missing folder' });
  const body = (await readBody(req)) as { model?: string; effort?: string };
  if (typeof body.model === 'string' && body.model.length > 0) {
    opts.setAgentModel(folder, body.model);
  }
  if (typeof body.effort === 'string' && body.effort.length > 0) {
    opts.setAgentEffort(folder, body.effort);
  }
  json(res, 200, {
    ok: true,
    model: opts.getAgentModel(folder) || opts.defaultModel,
    effort: opts.getAgentEffort(folder) || opts.defaultEffort,
  });
});

add('POST', /^\/api\/user\/chat$/, async (req, res, _url, opts) => {
  const body = (await readBody(req)) as {
    folder?: string;
    sessionId?: string;
    text?: string;
    senderName?: string;
    clientId?: string;
  };
  if (!body.folder || !body.text)
    return json(res, 400, { error: 'missing fields' });
  const sessionId = body.sessionId || 'legacy';
  ensureWebSession(body.folder, sessionId);
  const jid = `web:${body.folder}:${sessionId}`;
  opts.registerWebAgent(body.folder);
  opts.webChannel.ingest(jid, body.text, body.senderName || 'You');
  // Echo the inbound user message so other clients viewing this session mirror
  // it (and re-anchor scroll). The originating client dedups via clientId.
  webBroker.publish(jid, {
    type: 'user',
    jid,
    text: body.text,
    ts: Date.now(),
    clientId: body.clientId,
  });
  json(res, 202, { ok: true, jid, sessionId });
});

function ensureWebSession(folder: string, sessionId: string): void {
  if (getWebSession(folder, sessionId)) return;
  createWebSession({
    id: sessionId,
    folder,
    title: sessionId === 'legacy' ? 'Imported history' : null,
    created_at: new Date().toISOString(),
  });
}

type UploadKind = 'image' | 'video' | 'audio' | 'document' | 'voice';

function safeExtFromName(name: string, mime: string): string {
  const fromName = path.extname(name).toLowerCase();
  if (/^\.[a-z0-9]{1,8}$/.test(fromName)) return fromName;
  if (mime.includes('png')) return '.png';
  if (mime.includes('jpeg') || mime.includes('jpg')) return '.jpg';
  if (mime.includes('webp')) return '.webp';
  if (mime.includes('gif')) return '.gif';
  if (mime.includes('mp4')) return '.mp4';
  if (mime.includes('webm')) return '.webm';
  if (mime.includes('ogg')) return '.ogg';
  if (mime.includes('wav')) return '.wav';
  if (mime.includes('mpeg')) return '.mp3';
  if (mime.includes('pdf')) return '.pdf';
  return '.bin';
}

add('POST', /^\/api\/user\/chat\/upload$/, async (req, res, _url, opts) => {
  const raw = await readRawBody(req, UPLOAD_MAX_BYTES + 1024 * 1024);
  if (!raw) return json(res, 413, { error: 'payload too large' });
  let body: {
    folder?: string;
    sessionId?: string;
    kind?: UploadKind;
    fileName?: string;
    mimeType?: string;
    dataB64?: string;
    caption?: string;
    senderName?: string;
  };
  try {
    body = JSON.parse(raw.toString('utf-8'));
  } catch {
    return json(res, 400, { error: 'invalid json' });
  }
  const { folder, kind, fileName, mimeType, dataB64, caption, senderName } =
    body;
  if (!folder || !kind || !dataB64)
    return json(res, 400, { error: 'missing fields' });
  if (!['image', 'video', 'audio', 'document', 'voice'].includes(kind))
    return json(res, 400, { error: 'invalid kind' });

  let buffer: Buffer;
  try {
    buffer = Buffer.from(dataB64, 'base64');
  } catch {
    return json(res, 400, { error: 'invalid base64' });
  }
  if (buffer.length === 0) return json(res, 400, { error: 'empty file' });
  if (buffer.length > UPLOAD_MAX_BYTES)
    return json(res, 413, { error: 'file too large' });

  const sessionId = body.sessionId || 'legacy';
  ensureWebSession(folder, sessionId);
  const jid = `web:${folder}:${sessionId}`;
  opts.registerWebAgent(folder);

  // Voice: transcribe + ingest text only. Mirrors Telegram voice flow.
  if (kind === 'voice') {
    let transcript: string | null = null;
    try {
      transcript = await transcribeAudio(buffer, `web-voice-${Date.now()}`);
    } catch (err) {
      logger.warn({ err }, 'Web voice transcription failed');
    }
    const text = transcript
      ? `[Voice message] ${transcript}`
      : '[Voice message - transcription failed]';
    opts.webChannel.ingest(jid, text, senderName || 'You');
    return json(res, 202, { ok: true, kind, transcript });
  }

  // Persist file to per-agent media dir.
  const ext = safeExtFromName(fileName || '', mimeType || '');
  const mediaDir = path.join(agentVarDir(folder), 'media');
  fs.mkdirSync(mediaDir, { recursive: true });
  const base = `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`;
  const filePath = path.join(mediaDir, base);
  fs.writeFileSync(filePath, buffer);

  const captionPart = caption ? ` ${caption}` : '';
  const tagByKind: Record<Exclude<UploadKind, 'voice'>, string> = {
    image: 'Photo',
    video: 'Video',
    audio: 'Audio',
    document: 'Document',
  };
  const tag = tagByKind[kind as Exclude<UploadKind, 'voice'>];
  const text = `[${tag}: ${filePath}]${captionPart}`;
  opts.webChannel.ingest(jid, text, senderName || 'You');
  json(res, 202, { ok: true, kind, path: filePath });
});

add('GET', /^\/api\/user\/chat\/stream$/, (_req, res, url) => {
  const folder = url.searchParams.get('folder');
  const sessionId = url.searchParams.get('sessionId') || 'legacy';
  const jid = folder ? `web:${folder}:${sessionId}` : null;
  // Disable Nagle so small SSE chunks ship the moment they're written instead
  // of being coalesced for ~40ms / next ACK by the kernel.
  if (res.socket && typeof res.socket.setNoDelay === 'function') {
    res.socket.setNoDelay(true);
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(': connected\n\n');
  const channel = jid ? `out:${jid}` : 'out:*';

  const handler = (evt: WebOutboundEvent) => {
    res.write(`data: ${JSON.stringify(evt)}\n\n`);
  };
  webBroker.on(channel, handler);

  const ka = setInterval(() => res.write(': ka\n\n'), 25000);

  const cleanup = () => {
    clearInterval(ka);
    webBroker.off(channel, handler);
  };
  res.on('close', cleanup);
  res.on('error', cleanup);
});

add('GET', /^\/api\/user\/chat\/messages$/, (_req, res, url) => {
  const folder = url.searchParams.get('folder');
  if (!folder) return json(res, 400, { error: 'missing folder' });
  const sessionId = url.searchParams.get('sessionId') || 'legacy';
  const before = url.searchParams.get('before');
  const limit = Math.min(
    Math.max(parseInt(url.searchParams.get('limit') || '200', 10), 1),
    1000,
  );
  const jid = `web:${folder}:${sessionId}`;
  const rows = getMessagesByJid(jid, before, limit);
  // Returned in DB order (newest first); client reverses for render.
  json(res, 200, {
    messages: rows.map((m) => ({
      id: m.id,
      chatJid: m.chat_jid,
      sender: m.sender,
      senderName: m.sender_name,
      content: m.content,
      timestamp: m.timestamp,
      isFromMe: m.is_from_me === 1,
    })),
  });
});

// ─── Web session CRUD ─────────────────────────────────────────────────────

add('GET', /^\/api\/user\/chat\/sessions$/, (_req, res, url) => {
  const folder = url.searchParams.get('folder');
  if (!folder) return json(res, 400, { error: 'missing folder' });
  const includeArchived = url.searchParams.get('includeArchived') === '1';
  const rows = listWebSessions(folder, includeArchived);
  json(res, 200, {
    sessions: rows.map((s) => ({
      id: s.id,
      folder: s.folder,
      title: s.title,
      sdkSessionId: s.sdk_session_id,
      createdAt: s.created_at,
      lastMessageAt: s.last_message_at,
      pinned: s.pinned === 1,
      archived: s.archived === 1,
    })),
  });
});

add('POST', /^\/api\/user\/chat\/sessions$/, async (req, res) => {
  const body = (await readBody(req)) as { folder?: string; title?: string };
  if (!body.folder) return json(res, 400, { error: 'missing folder' });
  const id = randomUUID();
  const created_at = new Date().toISOString();
  createWebSession({
    id,
    folder: body.folder,
    title: body.title ?? null,
    created_at,
  });
  json(res, 201, {
    id,
    chatJid: `web:${body.folder}:${id}`,
    folder: body.folder,
    title: body.title ?? null,
    createdAt: created_at,
  });
});

add(
  'PATCH',
  /^\/api\/user\/chat\/sessions\/([^/]+)$/,
  async (req, res, url) => {
    const id = decodeURIComponent(url.pathname.split('/').pop()!);
    const body = (await readBody(req)) as {
      folder?: string;
      title?: string;
      pinned?: boolean;
      archived?: boolean;
    };
    if (!body.folder) return json(res, 400, { error: 'missing folder' });
    const existing = getWebSession(body.folder, id);
    if (!existing) return json(res, 404, { error: 'not found' });
    if (typeof body.title === 'string') {
      renameWebSession(body.folder, id, body.title);
    }
    if (typeof body.pinned === 'boolean') {
      pinWebSession(body.folder, id, body.pinned);
    }
    if (typeof body.archived === 'boolean') {
      archiveWebSession(body.folder, id, body.archived);
    }
    json(res, 200, { ok: true });
  },
);

add(
  'POST',
  /^\/api\/user\/chat\/sessions\/([^/]+)\/regenerate-title$/,
  async (req, res, url) => {
    const id = decodeURIComponent(url.pathname.split('/').slice(-2, -1)[0]);
    const body = (await readBody(req)) as { folder?: string };
    if (!body.folder) return json(res, 400, { error: 'missing folder' });
    const existing = getWebSession(body.folder, id);
    if (!existing) return json(res, 404, { error: 'not found' });
    clearWebSessionTitleManualFlag(body.folder, id);
    try {
      await generateAndPersistTitle(body.folder, id);
    } catch (err) {
      logger.warn({ err, folder: body.folder, id }, 'Regenerate-title failed');
      return json(res, 500, { error: 'title-gen failed' });
    }
    const updated = getWebSession(body.folder, id);
    json(res, 200, { ok: true, title: updated?.title ?? null });
  },
);

add(
  'DELETE',
  /^\/api\/user\/chat\/sessions\/([^/]+)$/,
  async (_req, res, url) => {
    const id = decodeURIComponent(url.pathname.split('/').pop()!);
    const folder = url.searchParams.get('folder');
    const hard = url.searchParams.get('hard') === '1';
    if (!folder) return json(res, 400, { error: 'missing folder' });
    const existing = getWebSession(folder, id);
    if (!existing) return json(res, 404, { error: 'not found' });
    if (hard) {
      deleteWebSession(folder, id);
    } else {
      archiveWebSession(folder, id, true);
    }
    json(res, 200, { ok: true });
  },
);

// Read-only JSONL transcript inspection lives under /admin so the user-facing
// chat surface stays focused on the live conversation. Same handlers, admin
// route prefix.
add('GET', /^\/api\/admin\/transcripts\/sessions$/, async (_req, res, url) => {
  const folder = url.searchParams.get('folder');
  if (!folder) return json(res, 400, { error: 'missing folder' });
  const limit = parseInt(url.searchParams.get('limit') || '50', 10);
  try {
    const sessions = await listSessions({
      dir: agentVarDir(folder),
      includeWorktrees: false,
      limit,
    });
    json(res, 200, {
      sessions: sessions.map((s) => ({
        sessionId: s.sessionId,
        summary: s.summary,
        firstPrompt: s.firstPrompt,
        lastModified: s.lastModified,
        createdAt: s.createdAt,
      })),
    });
  } catch (err) {
    logger.error({ err, folder }, 'listSessions failed');
    json(res, 500, { error: String(err) });
  }
});

add('GET', /^\/api\/admin\/transcripts\/messages$/, async (_req, res, url) => {
  const folder = url.searchParams.get('folder');
  const sessionId = url.searchParams.get('sessionId');
  if (!folder || !sessionId)
    return json(res, 400, { error: 'missing folder or sessionId' });
  if (!/^[0-9a-f-]{36}$/i.test(sessionId))
    return json(res, 400, { error: 'invalid sessionId' });
  try {
    const messages = await loadParsedTranscript(sessionId, agentVarDir(folder));
    json(res, 200, { messages });
  } catch (err) {
    logger.error({ err, folder, sessionId }, 'loadParsedTranscript failed');
    json(res, 500, { error: String(err) });
  }
});

add('GET', /^\/api\/user\/commands$/, (_req, res) => {
  json(res, 200, {
    commands: slashCommands.map((c) => ({
      name: c.name,
      description: c.description,
    })),
  });
});

// ─── Agent-media passthrough (per-agent persisted files) ───────────────────

function mediaContentType(file: string): string {
  return guessContentType(file);
}

add('GET', /^\/api\/user\/agent-media$/, (_req, res, url) => {
  const folder = url.searchParams.get('folder');
  const rel = url.searchParams.get('path');
  if (!folder || !rel) {
    res.writeHead(400);
    res.end('missing params');
    return;
  }
  const baseDir = path.resolve(agentVarDir(folder), 'media');
  // Accept absolute paths that resolve into baseDir, or names relative to it.
  let candidate = path.isAbsolute(rel)
    ? path.resolve(rel)
    : path.resolve(baseDir, rel);
  // Re-anchor by basename: stored media paths embed the data-root
  // (~/.bearclaw/var/agents/<folder>/media), which moves on rename/migration.
  // The filename within the flat per-agent media dir is the stable key, so a
  // stale-root or relative path still resolves. basename() strips any leading
  // directory, so this cannot escape baseDir (path traversal stays blocked).
  const insideBase =
    candidate === baseDir || candidate.startsWith(baseDir + path.sep);
  if (!insideBase || !fs.existsSync(candidate)) {
    const byName = path.join(baseDir, path.basename(rel));
    if (fs.existsSync(byName) && fs.statSync(byName).isFile()) {
      candidate = byName;
    }
  }
  if (candidate !== baseDir && !candidate.startsWith(baseDir + path.sep)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'content-type': mediaContentType(candidate),
    'cache-control': 'private, max-age=3600',
  });
  fs.createReadStream(candidate).pipe(res);
});

// ─── Media passthrough ──────────────────────────────────────────────────────

add('GET', /^\/api\/media\/([^/]+)$/, (_req, res, url) => {
  const file = decodeURIComponent(url.pathname.split('/').pop() || '');
  if (file.includes('..') || file.includes('/')) {
    res.writeHead(400);
    res.end('bad path');
    return;
  }
  const full = path.join(CACHE_DIR, 'web-media', file);
  if (!fs.existsSync(full)) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'content-type': guessContentType(file),
    'cache-control': 'public, max-age=31536000, immutable',
  });
  fs.createReadStream(full).pipe(res);
});

function guessContentType(file: string): string {
  const ext = path.extname(file).toLowerCase();
  switch (ext) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.mp4':
      return 'video/mp4';
    case '.ogg':
      return 'audio/ogg';
    case '.pdf':
      return 'application/pdf';
    default:
      return 'application/octet-stream';
  }
}

// ─── Workflow routes ────────────────────────────────────────────────────────

function workflowSummary(row: ReturnType<typeof listWorkflowRows>[number]) {
  const triggers = listTriggers(row.slug);
  const next = row.enabled
    ? triggers
        .filter((t) => t.enabled && t.next_run_at)
        .map((t) => t.next_run_at!)
        .sort()[0]
    : null;
  return {
    slug: row.slug,
    name: row.name,
    owner: row.owner,
    enabled: row.enabled,
    description: row.definition.description ?? null,
    tags: row.definition.tags ?? [],
    nodeCount: Object.keys(row.definition.nodes ?? {}).length,
    lastStatus: row.last_status,
    lastRunId: row.last_run_id,
    nextRunAt: next ?? null,
    triggers: triggers.map(triggerSummary),
    updatedAt: row.updated_at,
  };
}

function triggerSummary(t: ReturnType<typeof listTriggers>[number]) {
  const { token_hash: _hash, ...config } = t.config as Record<string, unknown>;
  return {
    id: t.id,
    slug: t.slug,
    type: t.type,
    source: t.source,
    config,
    args: t.args,
    enabled: t.enabled,
    nextRunAt: t.next_run_at,
    lastRunId: t.last_run_id,
    lastFiredAt: t.last_fired_at,
    createdBy: t.created_by,
  };
}

function runSummary(r: ReturnType<typeof listRuns>[number]) {
  return {
    id: r.id,
    slug: r.slug,
    status: r.status,
    triggerId: r.trigger_id,
    inputs: r.inputs,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    error: r.error,
    parentRunId: r.parent_run_id,
    forkedAtNode: r.forked_at_node,
  };
}

function waitSummary(w: ReturnType<typeof listOpenWaits>[number]) {
  const run = getRun(w.run_id);
  return {
    id: w.id,
    runId: w.run_id,
    slug: run?.slug ?? null,
    workflowName: run ? (getWorkflowRow(run.slug)?.name ?? run.slug) : null,
    nodeId: w.node_id,
    kind: w.kind,
    prompt: w.prompt,
    options: w.options,
    fields: w.fields,
    targets: w.targets,
    expiresAt: w.resume_at,
    createdAt: w.created_at,
  };
}

function describeError(err: unknown): string {
  if (err instanceof WorkflowValidationError)
    return `${err.message}: ${err.issues.join('; ')}`;
  return err instanceof Error ? err.message : String(err);
}

add('GET', /^\/api\/workflows\/stream$/, (_req, res) => {
  const socket = res.socket;
  if (socket && 'setNoDelay' in socket) socket.setNoDelay(true);
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(': connected\n\n');
  const handler = (evt: WorkflowStreamEvent) => {
    res.write(`data: ${JSON.stringify(evt)}\n\n`);
  };
  webBroker.on('wf:*', handler);
  const ka = setInterval(() => res.write(': ka\n\n'), 25000);
  const cleanup = () => {
    clearInterval(ka);
    webBroker.off('wf:*', handler);
  };
  res.on('close', cleanup);
  res.on('error', cleanup);
});

add('GET', /^\/api\/workflows$/, (_req, res) => {
  json(res, 200, { workflows: listWorkflowRows().map(workflowSummary) });
});

// Export/import move a definition between installs without touching files.
add('POST', /^\/api\/workflows\/import$/, async (req, res, url) => {
  const body = (await readBody(req)) as { definition?: unknown };
  if (!body.definition) return json(res, 400, { error: 'missing definition' });
  const replace = url.searchParams.get('replace') === '1';
  const slug = (body.definition as { slug?: unknown }).slug;
  if (typeof slug !== 'string' || !slug)
    return json(res, 400, { error: 'definition has no slug' });
  if (!replace && (getWorkflowDefinition(slug) || getWorkflowRow(slug)))
    return json(res, 409, { error: `workflow "${slug}" already exists` });
  try {
    const def = saveWorkflowDefinition(body.definition as never);
    webBroker.publishWorkflow({
      type: 'workflow.changed',
      slug: def.slug,
      ts: Date.now(),
    });
    json(res, 200, { ok: true, definition: def });
  } catch (err) {
    json(res, 400, { error: describeError(err) });
  }
});

add('GET', /^\/api\/workflows\/[^/]+\/export$/, (_req, res, url) => {
  const slug = decodeURIComponent(url.pathname.split('/')[3]);
  const row = getWorkflowRow(slug);
  if (!row) return json(res, 404, { error: 'unknown workflow' });
  const payload = `${JSON.stringify(row.definition, null, 2)}\n`;
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-disposition': `attachment; filename=${slug}.json`,
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
});

add('GET', /^\/api\/workflows\/[^/]+$/, (_req, res, url) => {
  const slug = decodeURIComponent(url.pathname.split('/').pop()!);
  const row = getWorkflowRow(slug);
  if (!row) return json(res, 404, { error: 'unknown workflow' });
  json(res, 200, {
    workflow: workflowSummary(row),
    definition: row.definition,
    runs: listRuns(slug, 20).map(runSummary),
  });
});

add('PUT', /^\/api\/workflows\/[^/]+$/, async (req, res, url) => {
  const slug = decodeURIComponent(url.pathname.split('/').pop()!);
  const body = (await readBody(req)) as { definition?: unknown };
  if (!body.definition) return json(res, 400, { error: 'missing definition' });
  try {
    const def = saveWorkflowDefinition(body.definition as never);
    if (def.slug !== slug)
      return json(res, 400, { error: 'slug does not match the path' });
    webBroker.publishWorkflow({
      type: 'workflow.changed',
      slug: def.slug,
      ts: Date.now(),
    });
    json(res, 200, { ok: true, definition: def });
  } catch (err) {
    json(res, 400, { error: describeError(err) });
  }
});

add('DELETE', /^\/api\/workflows\/[^/]+$/, (_req, res, url) => {
  const slug = decodeURIComponent(url.pathname.split('/').pop()!);
  if (!deleteWorkflow(slug))
    return json(res, 404, { error: 'unknown workflow' });
  webBroker.publishWorkflow({ type: 'workflow.changed', slug, ts: Date.now() });
  json(res, 200, { ok: true });
});

add('POST', /^\/api\/workflows\/[^/]+\/run$/, async (req, res, url) => {
  const slug = decodeURIComponent(url.pathname.split('/')[3]);
  const body = (await readBody(req)) as { inputs?: Record<string, unknown> };
  try {
    const result = await runManually(slug, body.inputs ?? {}, 'web');
    json(res, 200, {
      ok: true,
      status: result.status,
      runId: result.runId,
      run: result.runId ? runSummary(getRun(result.runId)!) : null,
    });
  } catch (err) {
    json(res, 400, { error: describeError(err) });
  }
});

add('POST', /^\/api\/workflows\/[^/]+\/enabled$/, async (req, res, url) => {
  const slug = decodeURIComponent(url.pathname.split('/')[3]);
  if (!getWorkflowRow(slug))
    return json(res, 404, { error: 'unknown workflow' });
  const body = (await readBody(req)) as { enabled?: boolean };
  if (typeof body.enabled !== 'boolean')
    return json(res, 400, { error: 'enabled must be a boolean' });
  setWorkflowEnabled(slug, body.enabled);
  webBroker.publishWorkflow({ type: 'workflow.changed', slug, ts: Date.now() });
  json(res, 200, { ok: true });
});

add('GET', /^\/api\/workflows\/[^/]+\/runs$/, (_req, res, url) => {
  const slug = decodeURIComponent(url.pathname.split('/')[3]);
  const limit = Math.min(
    Math.max(parseInt(url.searchParams.get('limit') || '50', 10), 1),
    200,
  );
  json(res, 200, { runs: listRuns(slug, limit).map(runSummary) });
});

add('GET', /^\/api\/triggers$/, (_req, res, url) => {
  const slug = url.searchParams.get('slug') || undefined;
  json(res, 200, { triggers: listTriggers(slug).map(triggerSummary) });
});

add('POST', /^\/api\/triggers$/, async (req, res) => {
  const body = (await readBody(req)) as {
    slug?: string;
    type?: string;
    config?: Record<string, unknown>;
    args?: Record<string, unknown>;
  };
  if (!body.slug || !body.type)
    return json(res, 400, { error: 'slug and type are required' });
  try {
    const trigger = createTrigger({
      slug: body.slug,
      type: body.type as Parameters<typeof createTrigger>[0]['type'],
      config: body.config ?? {},
      args: body.args ?? {},
      createdBy: 'web',
    });
    // The webhook token is returned once, here, and never stored in the clear.
    json(res, 200, {
      ok: true,
      trigger: triggerSummary(trigger),
      token: (trigger.config.token as string) ?? null,
    });
  } catch (err) {
    json(res, 400, { error: describeError(err) });
  }
});

add('PATCH', /^\/api\/triggers\/[^/]+$/, async (req, res, url) => {
  const id = decodeURIComponent(url.pathname.split('/').pop()!);
  const trigger = getTriggerRow(id);
  if (!trigger) return json(res, 404, { error: 'unknown trigger' });
  const body = (await readBody(req)) as {
    enabled?: boolean;
    config?: Record<string, unknown>;
    args?: Record<string, unknown>;
  };
  try {
    if (body.enabled !== undefined) setTriggerEnabled(id, body.enabled);
    if (body.config || body.args) {
      if (trigger.source === 'file')
        return json(res, 400, {
          error:
            'this trigger is declared by the workflow; edit the definition',
        });
      updateTriggerRow(id, {
        ...(body.config ? { config: body.config } : {}),
        ...(body.args ? { args: body.args } : {}),
      });
    }
    json(res, 200, { ok: true, trigger: triggerSummary(getTriggerRow(id)!) });
  } catch (err) {
    json(res, 400, { error: describeError(err) });
  }
});

add('DELETE', /^\/api\/triggers\/[^/]+$/, (_req, res, url) => {
  const id = decodeURIComponent(url.pathname.split('/').pop()!);
  try {
    deleteTrigger(id);
    json(res, 200, { ok: true });
  } catch (err) {
    json(res, 400, { error: describeError(err) });
  }
});

add('GET', /^\/api\/runs\/[^/]+$/, (_req, res, url) => {
  const id = decodeURIComponent(url.pathname.split('/').pop()!);
  const run = getRun(id);
  if (!run) return json(res, 404, { error: 'unknown run' });
  json(res, 200, {
    run: runSummary(run),
    definition: run.definition,
    steps: listSteps(id).map((s) => ({
      id: s.id,
      nodeId: s.node_id,
      attempt: s.attempt,
      status: s.status,
      port: s.port,
      output: s.output,
      error: s.error,
      agentSessionId: s.agent_session_id,
      startedAt: s.started_at,
      finishedAt: s.finished_at,
    })),
    waits: listWaitsForRun(id).map((w) => ({
      ...waitSummary(w),
      status: w.status,
      response: w.response,
      responder: w.responder,
      respondedVia: w.responded_via,
    })),
    timeline: listRunEvents(id),
  });
});

add('POST', /^\/api\/runs\/[^/]+\/cancel$/, async (req, res, url) => {
  const id = decodeURIComponent(url.pathname.split('/')[3]);
  if (!getRun(id)) return json(res, 404, { error: 'unknown run' });
  const body = (await readBody(req)) as { reason?: string };
  await cancelRun(id, body.reason ?? 'cancelled from the dashboard');
  json(res, 200, { ok: true });
});

add('POST', /^\/api\/runs\/[^/]+\/retry$/, async (req, res, url) => {
  const id = decodeURIComponent(url.pathname.split('/')[3]);
  const body = (await readBody(req)) as {
    from?: string;
    output?: unknown;
    node?: string;
  };
  if (!body.from) return json(res, 400, { error: 'missing from' });
  try {
    const forkId = await forkRun(
      id,
      body.from,
      body.node !== undefined
        ? { node: body.node, output: body.output }
        : undefined,
    );
    json(res, 200, { ok: true, runId: forkId });
  } catch (err) {
    json(res, 400, { error: describeError(err) });
  }
});

add('GET', /^\/api\/waits$/, (_req, res) => {
  json(res, 200, { waits: listOpenWaits('human').map(waitSummary) });
});

add('POST', /^\/api\/waits\/[^/]+\/respond$/, async (req, res, url) => {
  const id = decodeURIComponent(url.pathname.split('/')[3]);
  const wait = getWait(id);
  if (!wait || wait.status !== 'open')
    return json(res, 404, { error: 'no open wait with that id' });
  const body = (await readBody(req)) as { response?: unknown };
  await resolveWait(id, body.response, 'web', 'web');
  json(res, 200, { ok: true });
});

// Public: a signed, single-use link for one action on one wait. Sent to
// channels that cannot render buttons.
add('GET', /^\/r\/[^/]+$/, async (_req, res, url) => {
  const token = decodeURIComponent(url.pathname.slice(3));
  const claim = verifyActionToken(token);
  const page = (title: string, body: string, status = 200) => {
    const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:system-ui;margin:0;display:grid;place-items:center;height:100dvh;background:#0b0d10;color:#e6e6e6"><div style="text-align:center;padding:24px"><h1 style="font-size:18px;font-weight:600">${title}</h1><p style="font-size:14px;opacity:.7">${body}</p></div></body>`;
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(html),
    });
    res.end(html);
  };

  if (!claim)
    return page('Link expired', 'Answer from the inbox instead.', 400);
  const wait = getWait(claim.waitId);
  if (!wait) return page('Not found', 'That question no longer exists.', 404);
  if (wait.status !== 'open')
    return page('Already answered', 'Nothing left to do here.');

  const response =
    claim.action === 'approved'
      ? { approved: true }
      : claim.action === 'rejected'
        ? { approved: false }
        : { choice: claim.action };
  await resolveWait(claim.waitId, response, 'link', 'link');
  page('Thanks', `Recorded: ${claim.action}.`);
});

// Public: authenticated by the token in the path, deduped by run key so a
// retrying sender cannot start the same run twice.
add('POST', /^\/api\/hooks\/[^/]+$/, async (req, res, url) => {
  const token = decodeURIComponent(url.pathname.split('/').pop()!);
  const trigger = findWebhookTrigger(token);
  if (!trigger) return json(res, 404, { error: 'unknown hook' });
  const payload = await readBody(req);
  const key =
    (req.headers['x-idempotency-key'] as string | undefined) ??
    `${trigger.id}@${Date.now()}`;
  try {
    const result = await fireTrigger(trigger, payload, `hook:${key}`);
    json(res, 200, { ok: true, status: result.status, runId: result.runId });
  } catch (err) {
    json(res, 400, { error: describeError(err) });
  }
});

// ─── Agent channel ─────────────────────────────────────────────────────────
// Another AI agent converses with a bound folder. Public to the cookie gate,
// authenticated here by the channel's own bearer token, which opens nothing
// but these routes. A folder is reachable only once its channels map binds
// the bare channel name.

const AGENT_ROUTE = AGENT_CHANNEL_ROUTE_PREFIX.replace(/[/]/g, '\\/');
const AGENT_TEXT_MAX_BYTES = 256 * 1024;
const AGENT_WAIT_MAX_SEC = 600;

function agentChannelGate(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: HttpServerOpts,
): AgentChannel | null {
  const storedHash = getSetting(AGENT_CHANNEL_TOKEN_KEY);
  if (!opts.agentChannel || !storedHash) {
    json(res, 503, { error: 'channel not configured' });
    return null;
  }
  if (!verifyAgentChannelToken(req.headers.authorization, storedHash)) {
    json(res, 401, { error: 'unauthorized' });
    return null;
  }
  return opts.agentChannel;
}

function agentThreadJid(
  res: http.ServerResponse,
  opts: HttpServerOpts,
  folder: unknown,
  threadId: unknown,
): string | null {
  if (!isValidId(folder) || !isValidId(threadId)) {
    json(res, 400, { error: 'invalid folder or threadId' });
    return null;
  }
  if (!opts.registeredAgents()[agentChannelJid(folder)]) {
    json(res, 404, { error: 'folder not bound to this channel' });
    return null;
  }
  return agentChannelJid(folder, threadId);
}

function isOwnEcho(text: string): boolean {
  return [DISPLAY_NAME, ASSISTANT_NAME].some((p) => text.startsWith(`${p}:`));
}

add(
  'POST',
  new RegExp(`^${AGENT_ROUTE}/chat$`),
  async (req, res, url, opts) => {
    const channel = agentChannelGate(req, res, opts);
    if (!channel) return;
    const key = req.headers['x-idempotency-key'];
    if (typeof key !== 'string' || !key || key.length > 256)
      return json(res, 400, { error: 'missing x-idempotency-key' });
    const raw = await readRawBody(req, AGENT_TEXT_MAX_BYTES);
    if (!raw) return json(res, 413, { error: 'payload too large' });
    let body: {
      folder?: unknown;
      threadId?: unknown;
      text?: unknown;
      wait?: unknown;
    };
    try {
      body = JSON.parse(raw.toString('utf-8'));
    } catch {
      return json(res, 400, { error: 'invalid json' });
    }
    const jid = agentThreadJid(res, opts, body.folder, body.threadId);
    if (!jid) return;
    if (typeof body.text !== 'string' || !body.text.trim())
      return json(res, 400, { error: 'missing text' });
    if (isOwnEcho(body.text))
      return json(res, 422, { error: "text reads as this agent's own output" });

    const result = channel.ingest(jid, body.text, AGENT_CHANNEL_SENDER, key);
    if (result.status === 'rate_limited') {
      res.setHeader('retry-after', String(result.retryAfterSec));
      return json(res, 429, {
        error: 'thread turn cap reached',
        retryAfterSec: result.retryAfterSec,
      });
    }
    if (result.status === 'duplicate')
      return json(res, 200, {
        ok: true,
        jid,
        messageId: result.id,
        status: 'duplicate',
      });

    webBroker.publish(jid, {
      type: 'user',
      jid,
      text: body.text,
      ts: Date.now(),
    });

    const waitSec = Math.min(
      Math.max(Number(body.wait ?? url.searchParams.get('wait') ?? 0) || 0, 0),
      AGENT_WAIT_MAX_SEC,
    );
    if (!waitSec)
      return json(res, 202, {
        ok: true,
        jid,
        messageId: result.id,
        status: 'accepted',
      });

    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const waited = await channel.waitForReply(
      jid,
      result.id,
      waitSec * 1000,
      abort.signal,
    );
    if (res.writableEnded || res.destroyed) return;
    if (waited.status === 'reply')
      return json(res, 200, {
        ok: true,
        jid,
        messageId: result.id,
        status: 'reply',
        text: waited.text,
      });
    // Timeout or a turn that ended without a reply: the message stands, and
    // anything later arrives through the messages or stream routes.
    json(res, 202, {
      ok: true,
      jid,
      messageId: result.id,
      status: waited.status === 'timeout' ? 'pending' : 'no_reply',
    });
  },
);

add(
  'GET',
  new RegExp(`^${AGENT_ROUTE}/chat/messages$`),
  (req, res, url, opts) => {
    if (!agentChannelGate(req, res, opts)) return;
    const jid = agentThreadJid(
      res,
      opts,
      url.searchParams.get('folder'),
      url.searchParams.get('threadId'),
    );
    if (!jid) return;
    const before = url.searchParams.get('before');
    const limit = Math.min(
      Math.max(parseInt(url.searchParams.get('limit') || '200', 10) || 200, 1),
      1000,
    );
    const rows = getMessagesByJid(jid, before, limit);
    // Newest first, like the web channel's history route.
    json(res, 200, {
      messages: rows.map((m) => ({
        id: m.id,
        senderName: m.sender_name,
        content: m.content,
        timestamp: m.timestamp,
        fromAgent: m.is_from_me === 1,
      })),
    });
  },
);

add(
  'GET',
  new RegExp(`^${AGENT_ROUTE}/chat/stream$`),
  (req, res, url, opts) => {
    if (!agentChannelGate(req, res, opts)) return;
    const jid = agentThreadJid(
      res,
      opts,
      url.searchParams.get('folder'),
      url.searchParams.get('threadId'),
    );
    if (!jid) return;
    if (res.socket && typeof res.socket.setNoDelay === 'function') {
      res.socket.setNoDelay(true);
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(': connected\n\n');
    const topic = `out:${jid}`;
    const handler = (evt: WebOutboundEvent) => {
      res.write(`data: ${JSON.stringify(evt)}\n\n`);
    };
    webBroker.on(topic, handler);
    const ka = setInterval(() => res.write(': ka\n\n'), 25000);
    const cleanup = () => {
      clearInterval(ka);
      webBroker.off(topic, handler);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
  },
);

add(
  'GET',
  new RegExp(`^${AGENT_ROUTE}/chat/threads$`),
  (req, res, url, opts) => {
    if (!agentChannelGate(req, res, opts)) return;
    const folder = url.searchParams.get('folder');
    if (!isValidId(folder)) return json(res, 400, { error: 'invalid folder' });
    if (!opts.registeredAgents()[agentChannelJid(folder)])
      return json(res, 404, { error: 'folder not bound to this channel' });
    const prefix = `${agentChannelJid(folder)}:`;
    json(res, 200, {
      threads: getAllChats()
        .filter((c) => c.jid.startsWith(prefix))
        .map((c) => ({
          threadId: c.jid.slice(prefix.length),
          lastMessageAt: c.last_message_time,
        })),
    });
  },
);

// ─── Server bootstrap ───────────────────────────────────────────────────────

// Routes that bypass the cookie-auth gate. Everything else under /api/* must
// present a valid session cookie. Non-/api/* paths (none today) bypass too.
const PUBLIC_API: Array<RegExp> = [
  /^\/api\/auth\/login$/,
  /^\/api\/auth\/me$/,
  /^\/api\/auth\/logout$/,
  // First-run setup. Status is always readable; the password route serves the
  // install that has no password yet and 404s once onboarding is done.
  /^\/api\/setup\/status$/,
  /^\/api\/setup\/password$/,
  // Webhook triggers and approval links carry their own capability token.
  /^\/api\/hooks\/[^/]+$/,
  /^\/r\/[^/]+$/,
  // The agent channel checks its own bearer token in every handler.
  new RegExp(`^${AGENT_ROUTE}/chat(/(messages|stream|threads))?$`),
  // Media URLs are issued to authed clients; keep gated. If we ever need an
  // unauthenticated thumb/share endpoint, add a separate path here.
];

function isPublic(pathname: string): boolean {
  return PUBLIC_API.some((re) => re.test(pathname));
}

export function startHttpServer(opts: HttpServerOpts): http.Server {
  initAuth();
  const server = http.createServer(async (req, res) => {
    // Same-origin only. Web app is proxied through Next, so requests share
    // the origin. Refuse cross-origin to keep CSRF surface minimal.
    res.setHeader('vary', 'origin');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url || '/', `http://${HOST}`);
    } catch {
      res.writeHead(400);
      res.end('bad url');
      return;
    }

    // Auth gate for /api/*.
    if (url.pathname.startsWith('/api/') && !isPublic(url.pathname)) {
      const ctx = authenticate(req);
      if (!ctx.authed) {
        json(res, 401, { error: 'unauthorized', reason: ctx.reason });
        return;
      }
    }

    for (const route of routes) {
      if (route.method !== req.method) continue;
      if (!route.pattern.test(url.pathname)) continue;
      try {
        await route.handler(req, res, url, opts);
      } catch (err) {
        logger.error({ err, url: url.pathname }, 'HTTP route error');
        if (!res.headersSent) json(res, 500, { error: String(err) });
        else res.end();
      }
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  server.listen(DEFAULT_PORT, HOST, () => {
    logger.info({ host: HOST, port: DEFAULT_PORT }, 'HTTP server listening');
  });

  return server;
}
