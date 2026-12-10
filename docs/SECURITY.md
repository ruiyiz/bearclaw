# BearClaw Security Model

## Trust Model

| Entity           | Trust Level  | Rationale                                    |
| ---------------- | ------------ | -------------------------------------------- |
| Main agent       | Trusted      | Private self-chat, admin control             |
| Non-main agents  | Untrusted    | Other participants may be malicious          |
| Agent execution  | Host process | Runs directly on host, has filesystem access |
| Inbound messages | User input   | Potential prompt injection                   |
| Agent channel    | Untrusted    | Another AI agent, not the owner              |

## Security Boundaries

### 1. Session Isolation

Each agent runs with its own working directory (`~/.bearclaw/var/agents/{folder}/`) and conversation session:

- **Working directory isolation** — Agent's `cwd` is set to the agent's own folder under `var/agents/`
- **Session isolation** — Each agent has its own session ID in `~/.bearclaw/var/sessions.json`
- **Identity isolation** — Each agent has its own `IDENTITY.md` row; only the shared context rows are loaded across agents
- **Mirror is read-only** — Skills and context reach the agent as regenerated copies under `var/cache/`, linked into the cwd; a `PreToolUse` hook denies Write/Edit anywhere under that tree

**Important:** This is application-level isolation, not OS-level. Agents running on the host have full filesystem access. A determined prompt injection could access files outside the agent folder.

### 2. IPC Authorization

Outbound messages and handler operations are verified against the source agent's identity (in `src/app.ts`'s IPC watcher):

| Operation                                         | Main Agent | Non-Main Agent |
| ------------------------------------------------- | ---------- | -------------- |
| Send message to own chat                          | Yes        | Yes            |
| Send message to other chats                       | Yes        | No             |
| Schedule task / register handler for self         | Yes        | Yes            |
| Schedule task / register handler for other agents | Yes        | No             |
| Pause / resume / cancel any handler               | Yes        | Own only       |
| `register_agent`, `refresh_agents`                | Yes        | No             |
| `emit_event`, `reply_email`                       | Yes        | Yes            |
| `context_write` on own `IDENTITY.md`              | Yes        | Yes            |
| `context_write` on shared or another folder's row | Yes        | No             |

### 3. Agent Channel

A second AI agent (the caller) can converse with a bound folder over HTTP. The
channel's name is the `AGENT_CHANNEL` constant in `src/channels/agent-channel.ts`;
jids, routes (`/api/<name>/chat*`), the registry token and the CLI command derive
from it.

- **Off by default.** The channel starts only when a token exists. `bearclaw
<name> token` prints a new random token once and stores only its SHA-256 hash
  in the internal row `bearclaw.<name>.token_hash`; `revoke` deletes it.
- **Own capability, nothing more.** The routes skip the owner cookie gate and
  check `Authorization: Bearer <token>` against the hash in constant time. The
  token opens these routes only; the owner cookie does not open them.
- **Opt-in per folder.** A folder is reachable only when its channels map binds
  the bare channel name (wire jid `<name>:<folder>`). Binding `main` gives the
  caller the main agent's privileges and shared memory; a dedicated folder keeps
  it isolated.
- **Not the owner.** Inbound turns carry the fixed sender name `External agent`.
  The caller's text never runs slash commands, never answers workflow questions,
  and is never shown pending workflow waits.
- **Bounded.** Each thread accepts at most `<NAME>_TURNS_PER_HOUR` inbound turns
  per rolling hour (default 30); further posts get `429` with `retry-after`.
  Text that starts with this agent's own name prefix is refused.
- The HTTP server still binds `127.0.0.1`; exposing these routes beyond the host
  is a deployment step outside the repo.

### 4. Credential Handling

**Where secrets live.** Every credential is a row in the config database at
`~/.bearclaw/bearclaw.db`, created mode 0600. Rows flagged `secret` (any key
matching `TOKEN|KEY|PASSWORD|SECRET`) are redacted by the listing routes and the
CLI, but they are stored in the clear: file permissions and full-disk encryption
are the protection, not encryption at rest. The one hashed value is the web
password, kept as scrypt (N=16384, r=8, p=1, 16-byte salt, constant-time
compare) under `bearclaw.password_hash`.

**Environment precedence.** At boot the settings rows are copied into
`process.env` without overwriting anything already set, so an environment
variable always beats the database. `BEARCLAW_PASSWORD` overrides the stored
hash outright, which is the escape hatch when the password is lost.

**Inheritance.** Agent subprocesses inherit `process.env`, so a credential is
visible to any Bash the agent runs. Unchanged from the `.env` era: moving the
values into a database narrowed who can read them at rest, not what a running
agent can see.

**Export bundles.** `bearclaw export` writes the config database and the channel
credentials into one tarball, mode 0600, secrets in the clear. Treat a bundle
exactly like the database it contains.

> **Note:** Since agents run in-process, they can discover credentials via Bash or file operations. This is a trade-off of the bare-metal approach.

## Privilege Comparison

| Capability          | Main Agent                                     | Non-Main Agent                           |
| ------------------- | ---------------------------------------------- | ---------------------------------------- |
| Project root access | Full (cwd is agent folder, host fs accessible) | Full (host fs accessible)                |
| Agent folder        | `~/.bearclaw/var/agents/{folder}/` (cwd)       | `~/.bearclaw/var/agents/{folder}/` (cwd) |
| Shared context      | Read + write via `context_write`               | Read only                                |
| Network access      | Unrestricted                                   | Unrestricted                             |
| MCP tools           | All                                            | All                                      |

## Security Architecture Diagram

```
+------------------------------------------------------------------+
|                        UNTRUSTED ZONE                            |
|  Inbound channel + integration messages                          |
|  (WhatsApp / Telegram / iMessage / Email — potentially malicious)|
+--------------------------------+---------------------------------+
                                 |
                                 v  Trigger check, input escaping
+------------------------------------------------------------------+
|                     HOST PROCESS (TRUSTED)                       |
|  * Channel adapters & router                                     |
|  * Event bus & scheduler                                         |
|  * IPC watcher with per-agent authorization                      |
|  * Credentials from ~/.bearclaw/bearclaw.db (mode 0600)          |
|                                                                  |
|  +------------------------------------------------------------+  |
|  |                  AGENT (IN-PROCESS)                        |  |
|  |  * Claude Agent SDK query()                                |  |
|  |  * cwd: ~/.bearclaw/var/agents/{folder}/                   |  |
|  |  * Bash commands (runs on host!)                           |  |
|  |  * File operations (host filesystem access)                |  |
|  |  * Network access (unrestricted)                           |  |
|  +------------------------------------------------------------+  |
+------------------------------------------------------------------+
```

## Recommendations

- Only register trusted chats as agents
- Review workflows and their triggers periodically (`workflow_list` / `trigger_list`, or the Workflows module in the web UI)
- Monitor logs for unusual activity (`logs/bearclaw.log`, `~/.bearclaw/var/agents/*/logs/`)
- Keep export bundles off shared storage, and delete them once restored
- `bearclaw doctor` checks that `bearclaw.db` is still mode 0600
- For stronger isolation, consider running BearClaw itself inside a container or VM
