import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WS_REPLACED, attachWebSocketServer } from './ws.js';
import { listDirFiles, readDirFile, writeDirFile, deleteDirFile, searchDirFiles } from './fs-ops.js';
import { PersistentMissionStore, STATUS } from './store.js';
import { TrustAuthority, buildTrustProfile, normalizeAgentId } from './trust.js';
import { RateLimiter, clientAddress, numberSetting, rateLimitSettings } from './ratelimit.js';

export const VERSION = '2.2.0';
const PRODUCT = 'Sibidi by Coris Labs';
const PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));

// fs-ops accepts files up to 2 MB; JSON escaping can multiply that by three or more.
const MAX_MCP_BODY_BYTES = 8 * 1024 * 1024;
const MAX_VERIFY_BODY_BYTES = 64 * 1024;
const MAX_BATCH_CALLS = 100;
const OVERSIZED_DRAIN_MS = 1_000;
const MAX_TEXT = 200_000;
const MAX_SHORT_TEXT = 2_000;
const MAX_NAME = 120;
const MAX_PATH = 4_096;
const MAX_LIST = 200;
const MAX_CHECKPOINTS = 50;
const WS_REGISTER_TIMEOUT_MS = 10_000;
const WS_UNREGISTERED_MAX_BYTES = 64 * 1024;
const WS_HEARTBEAT_MS = 25_000;
const MAX_TTL_MINUTES = 1440;
const SPACE_GC_INTERVAL_MS = 5 * 60_000;
const DISK_BLOCK_BYTES = 4096;
const KEY_FOLDER = /^(sb|ab)_[\w-]{16}$/;

function genKey(prefix = 'sb') {
  return `${prefix}_${crypto.randomBytes(12).toString('base64url')}`;
}

/**
 * Throws on any malformed entry: skipping it would lock that user out, and skipping the only one would start
 * the server in open mode. The message gives the position, never the text, which may be a token.
 */
export function parseUsersMap(raw = '') {
  const map = new Map();
  const text = String(raw || '').trim();
  if (!text) return map;
  const malformed = (where) =>
    new Error(`BRIDGE_USERS (or --users) is malformed${where}. Expected name:token pairs separated by commas.`);
  text.split(',').forEach((part, i) => {
    const trimmed = part.trim();
    if (!trimmed) return;
    const idx = trimmed.indexOf(':');
    const user = trimmed.slice(0, Math.max(idx, 0)).trim();
    const token = trimmed.slice(idx + 1).trim();
    if (!user || !token) throw malformed(` at entry ${i + 1}`);
    // Two users with one token would be a single account, able to open each other's folders.
    if (map.has(token) && map.get(token) !== user) throw malformed(`: entry ${i + 1} reuses another user's token`);
    map.set(token, user);
  });
  if (map.size === 0) throw malformed('');
  return map;
}

const KEY_PROP = { type: 'string', description: 'Sibidi mission key (sb_..., legacy ab_... also accepted).' };

export const MCP_TOOLS = [
  {
    name: 'create_key',
    description:
      'Sibidi by Coris Labs: package a complete mission into one key (sb_...) that another AI agent (Claude Code, Cursor, Gemini, Antigravity, Codex, Windsurf) can pick up. Set target_files so the other agent reads only those files instead of re-scanning the repository. Give the user only the returned key to paste into the other chat.',
    inputSchema: {
      type: 'object',
      properties: {
        mission: {
          type: 'string',
          description: 'Complete description of what the other agent must do (goal, constraints, acceptance criteria).'
        },
        context: {
          type: 'string',
          description: 'Technical context already established (architecture, decisions made, stack).'
        },
        target_files: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Exact project-relative paths the mission needs. When set, open_key returns only this scope and skips the repository listing.'
        },
        deliverable: {
          type: 'string',
          description: 'The concrete result expected, used to confirm completion (e.g. "npm test passes with the new endpoint").'
        },
        model_hint: {
          type: 'string',
          description: 'Optional: model or agent best suited to this mission.'
        },
        verification_cmd: {
          type: 'string',
          description: 'Optional: command that checks the deliverable (e.g. "npm test"). Sibidi passes it along and never runs it.'
        },
        workspace: {
          type: 'string',
          description:
            'Optional: name of a connected PC/VPS folder. If omitted, your only connected folder is used, or a shared server space is created.'
        },
        from_agent: { type: 'string', description: 'Your agent name (e.g. Gemini, Claude Code).' },
        ttl_minutes: { type: 'number', description: 'Key lifetime in minutes, from 5 to 1440 (default: 180).' }
      },
      required: ['mission']
    }
  },
  {
    name: 'open_key',
    description:
      'IMPORTANT: as soon as the user pastes a key starting with "sb_" (or legacy "ab_") in the chat, even with no other text, call this tool IMMEDIATELY with that key. It claims the mission and returns its instructions, the file scope, and the latest checkpoint if another agent already started. Then do the work with read_file, write_file, search_files and delete_file, and call deliver when finished. To review a delivered mission use check_key instead: opening a delivered key reopens it for rework.',
    inputSchema: {
      type: 'object',
      properties: {
        key: KEY_PROP,
        agent_name: {
          type: 'string',
          description: 'Your agent name (e.g. Antigravity, Gemini, Cursor). Verified work is credited to this name.'
        }
      },
      required: ['key']
    }
  },
  {
    name: 'checkpoint_key',
    description:
      'Freeze your progress on a mission before you hit a usage limit, run out of context or switch models. Another agent can then open the same key and continue without losing anything.',
    inputSchema: {
      type: 'object',
      properties: {
        key: KEY_PROP,
        agent_name: { type: 'string', description: 'Your agent name.' },
        progress_summary: { type: 'string', description: 'What is done so far and every decision the next agent must know.' },
        modified_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Files you created or changed so far.'
        },
        next_steps: { type: 'string', description: 'What remains to be done, in order.' }
      },
      required: ['key', 'progress_summary']
    }
  },
  {
    name: 'list_files',
    description:
      'List the files of the project attached to a mission key. Not needed when open_key returned target_files.',
    inputSchema: {
      type: 'object',
      properties: {
        key: KEY_PROP,
        path: { type: 'string', description: 'Relative subfolder (default: ".").' }
      },
      required: ['key']
    }
  },
  {
    name: 'read_file',
    description: 'Read one file of the project attached to a mission key.',
    inputSchema: {
      type: 'object',
      properties: {
        key: KEY_PROP,
        path: { type: 'string', description: 'Relative path of the file to read.' }
      },
      required: ['key', 'path']
    }
  },
  {
    name: 'write_file',
    description: 'Create or overwrite one file of the project attached to a mission key.',
    inputSchema: {
      type: 'object',
      properties: {
        key: KEY_PROP,
        path: { type: 'string', description: 'Relative path of the file to write.' },
        content: { type: 'string', description: 'Full content of the file.' }
      },
      required: ['key', 'path', 'content']
    }
  },
  {
    name: 'search_files',
    description: 'Search for text in the files of the project attached to a mission key.',
    inputSchema: {
      type: 'object',
      properties: {
        key: KEY_PROP,
        query: { type: 'string', description: 'Text to search for.' }
      },
      required: ['key', 'query']
    }
  },
  {
    name: 'delete_file',
    description: 'Delete one file of the project attached to a mission key.',
    inputSchema: {
      type: 'object',
      properties: {
        key: KEY_PROP,
        path: { type: 'string', description: 'Relative path of the file to delete.' }
      },
      required: ['key', 'path']
    }
  },
  {
    name: 'deliver',
    description:
      'Call this once the mission is complete to submit your work and its summary. The key owner then reviews it with check_key.',
    inputSchema: {
      type: 'object',
      properties: {
        key: KEY_PROP,
        summary: { type: 'string', description: 'Clear summary of what was done and how it was checked.' },
        agent_name: { type: 'string', description: 'Your agent name.' }
      },
      required: ['key', 'summary']
    }
  },
  {
    name: 'check_key',
    description:
      'Check a mission key: lifecycle status (CREATED, CLAIMED, CHECKPOINTED, DELIVERED, VERIFIED), changed files, checkpoints and the delivery report. Once you have confirmed that a DELIVERED mission meets its deliverable, call it with mark_verified: true to issue a signed Proof-of-Execution receipt. Only the key owner can do this, and it permanently seals the key.',
    inputSchema: {
      type: 'object',
      properties: {
        key: KEY_PROP,
        mark_verified: {
          type: 'boolean',
          description: 'Set to true to confirm a DELIVERED mission and move it to VERIFIED (default: false).'
        }
      },
      required: ['key']
    }
  },
  {
    name: 'list_workspaces',
    description: 'List your PC/VPS folders currently connected to this Sibidi server.',
    inputSchema: { type: 'object', properties: {} }
  }
];

const TOOL_NAMES = new Set(MCP_TOOLS.map((t) => t.name));

/** Raw file system errors carry absolute paths of the host machine: keep the reason, drop the path. */
export function toEnglishError(message) {
  const text = String(message);
  const fsError = text.match(/^(E[A-Z]+): ([^,]+), /);
  return fsError ? `File system error (${fsError[1]}: ${fsError[2]}).` : text;
}

class HttpError extends Error {
  constructor(status, message, { rpcCode = -32600, headers = {} } = {}) {
    super(message);
    this.status = status;
    this.rpcCode = rpcCode;
    this.headers = headers;
  }
}

function readJson(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const tooLarge = () =>
      reject(
        new HttpError(413, `Request body too large (limit: ${maxBytes} bytes).`, { headers: { Connection: 'close' } })
      );
    let chunks = [];
    let size = 0;
    let drainTimer = null;
    req.on('data', (c) => {
      size += c.length;
      if (size <= maxBytes) {
        chunks.push(c);
      } else if (!drainTimer) {
        // Discard the rest without buffering it. Answering mid-upload can reset the connection before
        // the client reads the 413, so leave it a short, bounded time to finish sending.
        chunks = [];
        drainTimer = setTimeout(tooLarge, OVERSIZED_DRAIN_MS);
      }
    });
    req.on('end', () => {
      clearTimeout(drainTimer);
      if (size > maxBytes) return tooLarge();
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return reject(new HttpError(400, 'Empty request body: JSON expected.', { rpcCode: -32700 }));
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, 'Invalid JSON.', { rpcCode: -32700 }));
      }
    });
    req.on('error', reject);
  });
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, Retry-After',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS'
};

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    ...CORS_HEADERS,
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

/** The Host header is attacker-controlled and never needed, so it stays out of URL parsing. */
function parseRequestUrl(req) {
  try {
    return new URL(req.url || '/', 'http://localhost');
  } catch {
    return null;
  }
}

function isLoopbackUrl(value) {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname);
  } catch {
    return false;
  }
}

/**
 * A website open in the user's browser trying to drive a server that asks for no token. The Host header is no
 * help: with DNS rebinding, a website reaches this machine under its own domain name.
 */
function isWebsiteRequest(req) {
  const { origin } = req.headers;
  return Boolean(origin) && !isLoopbackUrl(origin);
}

function isFromThisMachine(req) {
  return /^(::ffff:)?127\.|^::1$/.test(req.socket.remoteAddress || '');
}

function toolOk(data) {
  return {
    content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }]
  };
}

function toolErr(msg) {
  return { isError: true, content: [{ type: 'text', text: msg }] };
}

function textArg(args, field, { max = MAX_TEXT, required = false } = {}) {
  const value = args[field] ?? '';
  if (typeof value !== 'string') throw new Error(`"${field}" must be a string.`);
  const text = value.trim();
  if (required && !text) throw new Error(`"${field}" is required.`);
  if (text.length > max) throw new Error(`"${field}" is too long (limit: ${max} characters).`);
  return text;
}

function pathArg(value, field = 'path') {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`"${field}" is required.`);
  if (value.includes('\0') || value.length > MAX_PATH) throw new Error(`"${field}" is not a valid path.`);
  return value;
}

function listArg(args, field) {
  const value = args[field] ?? [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new Error(`"${field}" must be an array of strings.`);
  }
  if (value.length > MAX_LIST) throw new Error(`"${field}" has too many entries (limit: ${MAX_LIST}).`);
  return value;
}

export function targetFilesArg(args) {
  const files = listArg(args, 'target_files').map((entry) => {
    const file = path.posix.normalize(pathArg(entry, 'target_files').trim().replace(/\\/g, '/'));
    if (file === '.' || file === '..' || file.startsWith('../') || file.startsWith('/') || /^[a-z]:/i.test(file)) {
      throw new Error(`"target_files" entries must be relative paths inside the project: ${entry}`);
    }
    return file;
  });
  return [...new Set(files)];
}

/**
 * Second check for shared server spaces, on top of resolveSafePath in fs-ops: a new file created through
 * a linked folder ("link/new.txt"), or a write to a dangling link, must not land outside the project.
 */
function assertNoLinkEscape(rootDir, targetPath) {
  const root = fs.realpathSync(rootDir);
  let probe = path.resolve(root, targetPath);
  while (!fs.lstatSync(probe, { throwIfNoEntry: false })) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  let rel = '..';
  try {
    rel = path.relative(root, fs.realpathSync(probe));
  } catch {
    // Dangling link: its destination cannot be checked, so treat it as outside.
  }
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Access denied outside the project: ${targetPath}`);
  }
}

/** Files count in whole disk blocks, so a flood of tiny or empty files cannot slip under the quota. */
function diskCost(bytes) {
  return Math.max(1, Math.ceil(bytes / DISK_BLOCK_BYTES)) * DISK_BLOCK_BYTES;
}

function measureFolder(dir) {
  let total = 0;
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    total += item.isFile() ? diskCost(fs.lstatSync(full).size) : DISK_BLOCK_BYTES;
    if (item.isDirectory()) total += measureFolder(full);
  }
  return total;
}

async function listFolders(dir) {
  const items = await fs.promises.readdir(dir, { withFileTypes: true });
  return items.filter((item) => item.isDirectory()).map((item) => item.name);
}

export function startBridgeServer({
  port = Number(process.env.PORT) || 8787,
  host = process.env.HOST || undefined,
  inviteCode = process.env.BRIDGE_INVITE_CODE || '',
  usersRaw = process.env.BRIDGE_USERS || '',
  stateFile = process.env.STATE_FILE || path.resolve('data/state.json'),
  workspacesRoot = process.env.WORKSPACES_DIR || path.join(os.tmpdir(), 'sibidi-workspaces'),
  // Next to the state file, so both land on the same persistent volume (data/ by default, /data in Docker).
  trustKeyFile = stateFile ? path.join(path.dirname(stateFile), 'trust-keypair.json') : null,
  trustPrivateKey = process.env.SIBIDI_TRUST_PRIVATE_KEY || '',
  publicDir = DEFAULT_PUBLIC_DIR,
  rateLimits = rateLimitSettings(),
  trustedProxies = numberSetting('SIBIDI_TRUSTED_PROXIES', null),
  // Per shared server space. Folders connected from a PC or VPS are the user's own disk and have no quota.
  maxWorkspaceMb = numberSetting('SIBIDI_MAX_WORKSPACE_MB', 50),
  // How long a shared folder outlives its key, for whoever still wants to copy the files off the server.
  workspaceGraceMs = numberSetting('SIBIDI_WORKSPACE_GRACE_MINUTES', 60) * 60_000,
  spaceGcIntervalMs = SPACE_GC_INTERVAL_MS,
  heartbeatMs = WS_HEARTBEAT_MS
} = {}) {
  const usersMap = parseUsersMap(usersRaw);
  // Tokens are compared without the spaces around them, so a code copied with one must not lock everyone out.
  const sharedCode = String(inviteCode).trim();
  fs.mkdirSync(workspacesRoot, { recursive: true });
  const authMode = usersMap.size > 0 ? 'users' : sharedCode ? 'invite' : 'open';
  const trust = new TrustAuthority({ keyFile: trustKeyFile, privateKey: trustPrivateKey });
  const store = new PersistentMissionStore(stateFile);
  const limiter = new RateLimiter(rateLimits);
  const startedAt = Date.now();
  // Open mode gives full access to the connected folders. An explicit HOST is the user's decision to share it.
  const localOnly = authMode === 'open' && !host;

  /** Why a request cannot be served without authentication, or an empty string. */
  function openModeRefusal(req) {
    if (authMode !== 'open') return '';
    if (localOnly && !isFromThisMachine(req)) {
      return 'This Sibidi server has no authentication and only answers on its own machine. Set BRIDGE_USERS or --invite to share it.';
    }
    return isWebsiteRequest(req) ? 'Browser requests from other websites are not allowed without authentication.' : '';
  }

  // Scores only count receipts this server can prove: edited or foreign-key receipts stay on disk but are ignored.
  const provenReceipts = store.receipts.filter((r) => trust.verifyReceipt(r));
  if (provenReceipts.length < store.receipts.length) {
    console.error(
      `[Sibidi] ${store.receipts.length - provenReceipts.length} stored receipt(s) do not match the current trust key and are ignored.`
    );
  }

  const remoteWorkspaces = new Map();

  function resolveOwner(token) {
    const clean = String(token || '').trim();
    if (authMode === 'users') {
      return usersMap.get(clean) || null;
    }
    if (authMode === 'invite') {
      return clean === sharedCode ? 'shared' : null;
    }
    return 'default';
  }

  /** Who is calling, as far as a token proves it: nobody in open mode, where "default" stands for everyone. */
  function authenticatedUser(token) {
    return authMode === 'open' ? null : resolveOwner(token);
  }

  /** Every request counts against its IP address; a request with a user's token also counts against that user. */
  function retryAfterSeconds(req, rule, { token = '', cost = 1 } = {}) {
    // GET and POST are counted apart: a web page may trigger GETs, and must not use up an agent's calls.
    const clients = [`${req.method} ip:${clientAddress(req, trustedProxies)}`];
    // The invite code is shared by everyone, so it does not identify a user.
    const user = authMode === 'users' ? resolveOwner(token) : null;
    if (user) clients.push(`${req.method} user:${user}`);
    const seconds = limiter.hit(rule, clients, cost);
    // Kept in memory until the next save: writing to disk here would let a flood keep the disk busy.
    if (seconds > 0) store.telemetry.rateLimitedCount += 1;
    return seconds;
  }

  function assertWithinRate(req, rule, options) {
    const seconds = retryAfterSeconds(req, rule, options);
    if (seconds > 0) {
      throw new HttpError(429, `Too many requests. Retry in ${seconds} seconds.`, {
        rpcCode: -32000,
        headers: { 'Retry-After': String(seconds) }
      });
    }
  }

  function getWorkspacesForOwner(owner) {
    const list = [];
    for (const w of remoteWorkspaces.values()) {
      if (w.owner === owner && w.ws && w.ws.readyState === 1) {
        list.push(w);
      }
    }
    return list;
  }

  function callRemote(workspace, method, params) {
    return new Promise((resolve, reject) => {
      if (!workspace.ws || workspace.ws.readyState !== 1) {
        return reject(new Error(`The remote folder "${workspace.name}" is disconnected.`));
      }
      const id = genKey('rpc');
      const timer = setTimeout(() => {
        workspace.pendingRpc.delete(id);
        reject(new Error(`Timed out on "${method}" (${workspace.name}).`));
      }, 30_000);

      workspace.pendingRpc.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        }
      });

      workspace.ws.sendJSON({ type: 'rpc_request', id, method, params });
    });
  }

  // Disk use per shared space, measured once and then updated on each change: measuring a full one takes a second.
  const spaceUsage = new Map();

  function writeSharedFile(mission, { path: file, content }) {
    const maxBytes = maxWorkspaceMb * 1024 * 1024;
    if (!maxBytes) return writeDirFile(mission.localDir, file, content);
    const target = path.resolve(mission.localDir, file);
    const used = spaceUsage.get(mission.key) ?? measureFolder(mission.localDir);
    const existing = fs.statSync(target, { throwIfNoEntry: false });
    const fileDelta = diskCost(Buffer.byteLength(content)) - (existing?.isFile() ? diskCost(existing.size) : 0);
    let newFolders = 0;
    for (let dir = path.dirname(target); !fs.existsSync(dir); dir = path.dirname(dir)) newFolders += DISK_BLOCK_BYTES;
    const added = newFolders + fileDelta;
    if (added > 0 && used + added > maxBytes) {
      throw new Error(
        `Workspace storage quota exceeded (limit: ${maxWorkspaceMb} MB). Delete files you no longer need, or connect a folder with "sibidi connect".`
      );
    }
    // A write that fails may still have created its folders.
    spaceUsage.set(mission.key, used + newFolders);
    const result = writeDirFile(mission.localDir, file, content);
    spaceUsage.set(mission.key, used + added);
    return result;
  }

  function deleteSharedFile(mission, { path: file }) {
    const size = fs.statSync(path.resolve(mission.localDir, file), { throwIfNoEntry: false })?.size ?? 0;
    const result = deleteDirFile(mission.localDir, file);
    const used = spaceUsage.get(mission.key);
    if (used !== undefined) spaceUsage.set(mission.key, used - diskCost(size));
    return result;
  }

  /**
   * Deletes shared folders whose key expired or was sealed. Only <workspacesRoot>/<owner>/<key> is ever
   * considered, never a path read from the state file, and links are not followed.
   */
  async function removeRetiredSpaces() {
    const now = Date.now();
    const failed = new Set();
    let removed = 0;
    for (const owner of await listFolders(workspacesRoot)) {
      for (const key of await listFolders(path.join(workspacesRoot, owner))) {
        if (!KEY_FOLDER.test(key)) continue;
        const folder = path.join(workspacesRoot, owner, key);
        try {
          let retiredAt = store.retiredAt(key);
          if (retiredAt === undefined) {
            // Another server sharing this directory may still use it: wait until any key must have expired.
            retiredAt = (await fs.promises.stat(folder)).mtimeMs + MAX_TTL_MINUTES * 60_000;
          }
          if (retiredAt === null || now - retiredAt < workspaceGraceMs) continue;
          await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 3 });
          removed += 1;
        } catch (err) {
          failed.add(key);
          console.error(`[Sibidi] Could not remove an expired shared folder (${err.code || 'unknown error'}); will retry.`);
        }
      }
    }
    for (const [key, expiredAt] of store.expiredSpaces) {
      if (now - expiredAt >= workspaceGraceMs && !failed.has(key)) store.expiredSpaces.delete(key);
    }
    for (const key of spaceUsage.keys()) {
      if (store.retiredAt(key) !== null) spaceUsage.delete(key);
    }
    if (removed > 0) console.log(`[Sibidi] Removed ${removed} shared folder(s) of expired or verified keys.`);
  }

  let spaceGc = null;
  function startSpaceGc() {
    if (spaceGc) return;
    spaceGc = removeRetiredSpaces()
      .catch((err) => console.error(`[Sibidi] Shared folder cleanup failed (${err.code || err.message}).`))
      .finally(() => (spaceGc = null));
  }
  let spaceGcTimer = null;

  async function runWorkspaceOp(mission, method, params) {
    if (mission.remoteWorkspaceKey) {
      const remote = remoteWorkspaces.get(mission.remoteWorkspaceKey);
      if (!remote || remote.ws.readyState !== 1) {
        throw new Error(
          `The remote folder "${mission.remoteWorkspaceName}" is temporarily disconnected (it reconnects automatically).`
        );
      }
      return callRemote(remote, method, params);
    }
    // The shared space lives in the temp folder by default, which the OS may clear between restarts.
    if (fs.mkdirSync(mission.localDir, { recursive: true })) spaceUsage.delete(mission.key);
    if (params.path !== undefined) assertNoLinkEscape(mission.localDir, params.path);
    if (method === 'list_files') return { entries: listDirFiles(mission.localDir, params.path) };
    if (method === 'read_file') return readDirFile(mission.localDir, params.path);
    if (method === 'write_file') return writeSharedFile(mission, params);
    if (method === 'delete_file') return deleteSharedFile(mission, params);
    if (method === 'search_files') return searchDirFiles(mission.localDir, params.query);
    throw new Error(`Unknown operation: ${method}`);
  }

  function createKey(args, callerToken) {
    const owner = resolveOwner(callerToken);
    if (!owner) {
      return toolErr('Access denied: a valid token is required to create a key (?token=... in the MCP URL, or an Authorization header).');
    }

    const mission = textArg(args, 'mission', { required: true });
    const context = textArg(args, 'context');
    const targetFiles = targetFilesArg(args);
    const deliverable = textArg(args, 'deliverable');
    const modelHint = textArg(args, 'model_hint', { max: MAX_NAME }) || null;
    const verificationCmd = textArg(args, 'verification_cmd', { max: MAX_SHORT_TEXT }) || null;
    const fromAgent = textArg(args, 'from_agent', { max: MAX_NAME }) || 'Lead agent';

    const key = genKey();
    const ttl = Math.max(5, Math.min(MAX_TTL_MINUTES, Number(args.ttl_minutes) || 180));
    const ownerWorkspaces = getWorkspacesForOwner(owner);
    let remoteWorkspaceKey = null;
    let remoteWorkspaceName = null;
    let localDir = null;

    if (args.workspace) {
      const match = ownerWorkspaces.find((w) => w.name === args.workspace);
      if (!match) {
        return toolErr(
          `Connected folder "${args.workspace}" not found for "${owner}". Available: ${
            ownerWorkspaces.map((w) => w.name).join(', ') || 'none'
          }`
        );
      }
      remoteWorkspaceKey = `${owner}:${match.name}`;
      remoteWorkspaceName = match.name;
    } else if (ownerWorkspaces.length === 1) {
      remoteWorkspaceKey = `${owner}:${ownerWorkspaces[0].name}`;
      remoteWorkspaceName = ownerWorkspaces[0].name;
    } else {
      const dir = path.join(workspacesRoot, owner, key);
      fs.mkdirSync(dir, { recursive: true });
      localDir = fs.realpathSync(dir);
    }

    store.telemetry.keysCreated += 1;
    store.set(key, {
      key,
      owner,
      mission,
      context,
      targetFiles,
      deliverable,
      modelHint,
      verificationCmd,
      fromAgent,
      workerAgent: null,
      workerUser: null,
      remoteWorkspaceKey,
      remoteWorkspaceName,
      localDir,
      status: STATUS.CREATED,
      changedFiles: [],
      checkpoints: [],
      filesReadCount: 0,
      handoffCount: 0,
      deliverySummary: null,
      createdAt: Date.now(),
      expiresAt: Date.now() + ttl * 60_000
    });

    return toolOk({
      key,
      owner,
      status: STATUS.CREATED,
      workspace: remoteWorkspaceName || 'shared-server-space',
      target_files: targetFiles,
      expires_in_minutes: ttl,
      instruction: `Give the user ONLY this key to paste into the other chat: ${key}`
    });
  }

  async function openKey(mission, args) {
    const agentName = textArg(args, 'agent_name', { max: MAX_NAME }) || 'Anonymous';
    const scoped = mission.targetFiles.length > 0;
    const files = scoped
      ? mission.targetFiles.map((file) => ({ path: file, type: 'file' }))
      : (await runWorkspaceOp(mission, 'list_files', { path: '.' })).entries;

    // The listing above may have waited on a remote folder: never pull a key back out of its final state.
    assertNotSealed(mission);
    mission.status = STATUS.CLAIMED;
    mission.workerAgent = agentName;
    store.save();

    const checkpoint = mission.checkpoints.at(-1) || null;
    const steps = [];
    if (checkpoint) steps.push('Another agent already started: continue from "checkpoint" and do not redo finished work.');
    steps.push(
      scoped
        ? 'Read only the files listed in target_files; do not scan the rest of the repository unless the mission cannot be done without it.'
        : 'Use read_file and search_files to find what you need.'
    );
    steps.push('Do the work with read_file, write_file, search_files and delete_file using this same key.');
    if (mission.verificationCmd) steps.push('Check your work with verification_cmd if you are able to run commands.');
    steps.push(
      'Call deliver(key, summary) when finished, or checkpoint_key(key, progress_summary, next_steps) before you hit a usage limit.'
    );

    return toolOk({
      key: mission.key,
      status: mission.status,
      from_agent: mission.fromAgent,
      workspace: mission.remoteWorkspaceName || 'shared-server-space',
      mission: mission.mission,
      context: mission.context,
      deliverable: mission.deliverable,
      target_files: mission.targetFiles,
      model_hint: mission.modelHint,
      verification_cmd: mission.verificationCmd,
      files,
      changed_files: mission.changedFiles,
      handoffCount: mission.handoffCount,
      checkpoint,
      next_step: steps.join(' ')
    });
  }

  // File changes still running, per key. Delivering in the meantime would leave them out of the signed receipt.
  const runningChanges = new Map();

  async function changeFiles(mission, method, params) {
    assertEditable(mission);
    runningChanges.set(mission.key, (runningChanges.get(mission.key) ?? 0) + 1);
    try {
      const res = await runWorkspaceOp(mission, method, params);
      recordChange(mission, method === 'delete_file' ? `deleted:${res.deleted}` : res.path);
      return res;
    } finally {
      const left = runningChanges.get(mission.key) - 1;
      if (left > 0) runningChanges.set(mission.key, left);
      else runningChanges.delete(mission.key);
    }
  }

  function checkpointKey(mission, args) {
    const progressSummary = textArg(args, 'progress_summary', { required: true });
    const agentName = textArg(args, 'agent_name', { max: MAX_NAME });
    const nextSteps = Array.isArray(args.next_steps) ? listArg(args, 'next_steps') : textArg(args, 'next_steps');
    const modifiedFiles = listArg(args, 'modified_files');
    if (mission.status !== STATUS.CLAIMED && mission.status !== STATUS.CHECKPOINTED) {
      return toolErr(`Cannot checkpoint a key in state ${mission.status}. Claim it first with open_key.`);
    }

    if (agentName) mission.workerAgent = agentName;
    mission.checkpoints.push({
      agent_name: mission.workerAgent,
      progress_summary: progressSummary,
      modified_files: modifiedFiles,
      next_steps: nextSteps,
      created_at: new Date().toISOString()
    });
    mission.checkpoints = mission.checkpoints.slice(-MAX_CHECKPOINTS);
    mission.status = STATUS.CHECKPOINTED;
    mission.handoffCount += 1;
    store.telemetry.handoffCount += 1;
    store.save();
    return toolOk({
      checkpointed: true,
      key: mission.key,
      status: mission.status,
      handoffCount: mission.handoffCount,
      instruction: `Progress saved. Give the user ONLY this key so another agent can continue: ${mission.key}`
    });
  }

  function deliver(mission, args, callerToken) {
    const summary = textArg(args, 'summary', { required: true });
    const agentName = textArg(args, 'agent_name', { max: MAX_NAME });
    if (mission.status === STATUS.CREATED) {
      return toolErr('Cannot deliver a key that nobody has claimed. Call open_key first.');
    }
    if (runningChanges.has(mission.key)) {
      return toolErr('A file change is still in progress on this mission. Wait for its answer, then deliver again.');
    }
    if (mission.status !== STATUS.DELIVERED) store.telemetry.keysDelivered += 1;
    mission.status = STATUS.DELIVERED;
    mission.deliverySummary = summary;
    if (agentName) mission.workerAgent = agentName;
    // Taken from the delivery itself: crediting whoever opened the key would let someone else deliver in their name.
    mission.workerUser = authenticatedUser(callerToken);
    mission.deliveredAt = Date.now();
    store.save();
    return toolOk({
      delivered: true,
      key: mission.key,
      status: mission.status,
      changedFiles: mission.changedFiles,
      filesReadCount: mission.filesReadCount,
      handoffCount: mission.handoffCount,
      summary: mission.deliverySummary
    });
  }

  function checkKey(mission, args, callerToken) {
    const markVerified = args.mark_verified ?? false;
    if (typeof markVerified !== 'boolean') return toolErr('"mark_verified" must be true or false.');
    const isOwner = resolveOwner(callerToken) === mission.owner;
    const wasSealed = mission.status === STATUS.VERIFIED;

    if (markVerified) {
      // The key alone is not enough: the worker holds it too, and would be certifying its own work.
      if (!isOwner) {
        return toolErr('Access denied: only the owner of this key can mark it as verified. Use the MCP URL (token) that created it.');
      }
      if (!wasSealed) {
        if (mission.status !== STATUS.DELIVERED) {
          return toolErr(`Cannot verify a key in state ${mission.status}. It must be DELIVERED first.`);
        }
        const receipt = trust.issueReceipt(mission, authenticatedUser(callerToken));
        mission.status = STATUS.VERIFIED;
        mission.verifiedAt = Date.parse(receipt.verified_at);
        store.receipts.push(receipt);
        provenReceipts.push(receipt);
        store.telemetry.keysVerified += 1;
      }
      store.save();
    }

    const view = {
      key: mission.key,
      status: mission.status,
      workerAgent: mission.workerAgent,
      filesReadCount: mission.filesReadCount,
      handoffCount: mission.handoffCount
    };
    if (mission.status === STATUS.VERIFIED) {
      view.receipt = store.findReceipt(mission.key);
      // The public receipt contains the key, so from now on holding the key proves nothing.
      if (wasSealed && (authMode === 'open' || !isOwner)) {
        view.note = 'This key is sealed. Mission details are only shown to its authenticated owner.';
        return toolOk(view);
      }
    }
    return toolOk({
      ...view,
      owner: mission.owner,
      fromAgent: mission.fromAgent,
      mission: mission.mission,
      targetFiles: mission.targetFiles,
      deliverable: mission.deliverable,
      modelHint: mission.modelHint,
      verificationCmd: mission.verificationCmd,
      changedFiles: mission.changedFiles,
      checkpoints: mission.checkpoints,
      deliverySummary: mission.deliverySummary
    });
  }

  function assertNotSealed(mission) {
    if (mission.status === STATUS.VERIFIED) {
      throw new Error('this key is VERIFIED and permanently sealed. Create a new key for further work.');
    }
  }

  /** What the owner verifies must be what was delivered. */
  function assertEditable(mission) {
    if (mission.status === STATUS.DELIVERED) {
      throw new Error('this mission is already DELIVERED. Call open_key to reopen it before changing files.');
    }
  }

  function recordChange(mission, entry) {
    if (mission.changedFiles.includes(entry)) return;
    mission.changedFiles.push(entry);
    store.save();
  }

  async function executeTool(name, rawArgs, callerToken = '') {
    if (!TOOL_NAMES.has(name)) return toolErr(`Unknown tool: ${name}`);
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    try {
      if (name === 'list_workspaces') {
        const owner = resolveOwner(callerToken);
        if (!owner) {
          return toolErr('Access denied: invalid or missing token (?token=... in the MCP URL, or an Authorization header).');
        }
        return toolOk({
          owner,
          connectedWorkspaces: getWorkspacesForOwner(owner).map((w) => w.name)
        });
      }
      if (name === 'create_key') return createKey(args, callerToken);

      const mission = store.getValid(args.key);
      if (!mission) {
        return toolErr('Key not found or expired. Ask the other agent for a new sb_... key.');
      }
      if (name === 'check_key') return checkKey(mission, args, callerToken);

      assertNotSealed(mission);
      if (name === 'open_key') return await openKey(mission, args);
      if (name === 'checkpoint_key') return checkpointKey(mission, args);
      if (name === 'deliver') return deliver(mission, args, callerToken);

      if (name === 'list_files') {
        const target = args.path ? pathArg(args.path) : '.';
        return toolOk(await runWorkspaceOp(mission, 'list_files', { path: target }));
      }
      if (name === 'search_files') {
        const query = textArg(args, 'query', { max: MAX_SHORT_TEXT, required: true });
        return toolOk(await runWorkspaceOp(mission, 'search_files', { query }));
      }

      const target = pathArg(args.path);
      if (name === 'read_file') {
        // Reads made while preparing or reviewing a mission are not the worker's token cost.
        const isWork = mission.status === STATUS.CLAIMED || mission.status === STATUS.CHECKPOINTED;
        const res = await runWorkspaceOp(mission, 'read_file', { path: target });
        if (isWork) {
          mission.filesReadCount += 1;
          store.telemetry.filesReadCount += 1;
          store.save();
        }
        return toolOk(res);
      }

      if (name === 'delete_file') return toolOk(await changeFiles(mission, name, { path: target }));
      // Without this check a forgotten argument would silently empty an existing file.
      if (typeof args.content !== 'string') return toolErr('"content" is required and must be a string.');
      return toolOk(await changeFiles(mission, 'write_file', { path: target, content: args.content }));
    } catch (err) {
      return toolErr(`Error (${name}): ${toEnglishError(err.message)}`);
    }
  }

  async function handleRpc(rpc, callerToken, session) {
    if (!rpc || rpc.jsonrpc !== '2.0' || !rpc.method) {
      return { jsonrpc: '2.0', id: rpc?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request.' } };
    }
    if (rpc.id === undefined) return null;
    const reply = (result) => ({ jsonrpc: '2.0', id: rpc.id, result });
    if (rpc.method === 'initialize') {
      session.id = session.id || crypto.randomUUID();
      return reply({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'Sibidi', version: VERSION }
      });
    }
    if (rpc.method === 'ping') return reply({});
    if (rpc.method === 'tools/list') return reply({ tools: MCP_TOOLS });
    if (rpc.method === 'tools/call') return reply(await executeTool(rpc.params?.name, rpc.params?.arguments, callerToken));
    return { jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: `Unknown method: ${rpc.method}` } };
  }

  async function handleMcpPost(req, res, url) {
    const callerToken =
      url.searchParams.get('token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim() || '';
    const session = { id: req.headers['mcp-session-id'] || null };
    let result;
    try {
      assertWithinRate(req, 'mcp', { token: callerToken });
      const payload = await readJson(req, MAX_MCP_BODY_BYTES);
      if (Array.isArray(payload)) {
        if (payload.length === 0 || payload.length > MAX_BATCH_CALLS) {
          throw new HttpError(400, `A JSON-RPC batch must contain 1 to ${MAX_BATCH_CALLS} requests.`);
        }
        if (payload.length > 1) assertWithinRate(req, 'mcp', { token: callerToken, cost: payload.length - 1 });
        result = [];
        // In order: an agent that sends "write, then deliver" in one batch expects the write to come first.
        for (const rpc of payload) {
          const reply = await handleRpc(rpc, callerToken, session);
          if (reply) result.push(reply);
        }
      } else {
        result = await handleRpc(payload, callerToken, session);
      }
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      return sendJson(
        res,
        err.status,
        { jsonrpc: '2.0', id: null, error: { code: err.rpcCode, message: err.message } },
        err.headers
      );
    }
    if (!result || (Array.isArray(result) && result.length === 0)) {
      res.writeHead(202, CORS_HEADERS);
      return res.end();
    }
    return sendJson(res, 200, result, session.id ? { 'Mcp-Session-Id': session.id } : {});
  }

  async function handleVerifyReceipt(req, res) {
    let body;
    try {
      body = await readJson(req, MAX_VERIFY_BODY_BYTES);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      return sendJson(res, err.status, { valid: false, error: err.message }, err.headers);
    }
    if (!body?.receipt || typeof body.receipt !== 'object') {
      return sendJson(res, 400, { valid: false, error: 'Body must be { "receipt": { ... } }.' });
    }
    return sendJson(res, 200, { valid: trust.verifyReceipt(body.receipt) });
  }

  function handleTrustProfile(res, rawAgentId) {
    let agentId = '';
    try {
      agentId = normalizeAgentId(decodeURIComponent(rawAgentId));
    } catch {
      // Malformed percent-encoding: reported below as an invalid id.
    }
    if (!agentId) return sendJson(res, 400, { error: 'Invalid agent_id.' });
    return sendJson(res, 200, buildTrustProfile(agentId, provenReceipts, trust.publicKeyPem));
  }

  async function sendLandingPage(res) {
    let html;
    try {
      html = await fs.promises.readFile(path.join(publicDir, 'index.html'));
    } catch {
      return false;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(html);
    return true;
  }

  async function handleRequest(req, res) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      return res.end();
    }

    const url = parseRequestUrl(req);
    if (!url) return sendJson(res, 400, { error: 'Invalid URL.' });
    const { pathname } = url;

    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, {
        status: 'ok',
        service: 'sibidi',
        version: VERSION,
        authMode,
        activeKeys: store.size,
        connectedWorkspaces: remoteWorkspaces.size
      });
    }

    if (req.method === 'GET' && pathname === '/metrics') {
      return sendJson(res, 200, {
        service: 'sibidi',
        version: VERSION,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        activeKeys: store.size,
        keysByStatus: store.countByStatus(),
        ...store.telemetry,
        receiptsIssued: provenReceipts.length,
        connectedWorkspaces: remoteWorkspaces.size
      });
    }

    if (req.method === 'POST' && pathname === '/v1/trust/verify') {
      assertWithinRate(req, 'verify');
      return handleVerifyReceipt(req, res);
    }

    const trustRoute = pathname.match(/^\/v1\/trust\/([^/]+)$/);
    if (req.method === 'GET' && trustRoute) {
      assertWithinRate(req, 'trust');
      return handleTrustProfile(res, trustRoute[1]);
    }

    if (pathname === '/mcp' || pathname === '/') {
      if (req.method === 'GET') {
        if (pathname === '/mcp') assertWithinRate(req, 'mcp');
        const accept = req.headers.accept || '';
        if (accept.includes('text/event-stream')) {
          // Required by the MCP specification. Clients take any other answer for a broken stream and reconnect forever.
          return sendJson(res, 405, { error: 'This server does not offer an event stream.' }, { Allow: 'POST, DELETE' });
        }
        const isBrowser = accept.includes('text/html');
        if (pathname === '/' && isBrowser && (await sendLandingPage(res))) return;
        return sendJson(res, 200, {
          name: PRODUCT,
          version: VERSION,
          transport: 'streamable-http',
          endpoint: '/mcp',
          authMode
        });
      }
      const refusal = openModeRefusal(req);
      if (refusal) return sendJson(res, 403, { error: refusal });
      if (req.method === 'DELETE') {
        res.writeHead(204, CORS_HEADERS);
        return res.end();
      }
      if (req.method === 'POST') return handleMcpPost(req, res, url);
    }

    return sendJson(res, 404, { error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message }, err.headers);
      // An aborted upload also lands here; there is nobody left to answer.
      if (req.destroyed && !req.complete) return;
      console.error(`[Sibidi] Request failed: ${err.message}`);
      if (res.headersSent) res.destroy();
      else sendJson(res, 500, { error: 'Internal server error.' });
    });
  });

  // ws.js parses the raw URL without a guard, so a malformed upgrade is refused before reaching it.
  const upgrades = new EventEmitter();
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    // Node keeps upgraded sockets half-open: without this, a client that vanished would linger as connected.
    socket.on('end', () => socket.end());
    const refuse = (status, header = '') =>
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n${header}\r\n`, () => socket.destroy());
    if (!parseRequestUrl(req)) return refuse('400 Bad Request');
    if (openModeRefusal(req)) return refuse('403 Forbidden');
    const seconds = retryAfterSeconds(req, 'ws');
    if (seconds > 0) return refuse('429 Too Many Requests', `Retry-After: ${seconds}\r\n`);
    upgrades.emit('upgrade', req, socket, head);
  });

  attachWebSocketServer(upgrades, {
    pathPrefix: '/ws/host',
    onConnection: (ws) => {
      let entry = null;
      // Without a listener, a client dropping its connection abruptly would crash the whole process.
      ws.on('error', () => {});

      // A socket that has not authenticated yet may neither linger nor fill the memory.
      const registerTimer = setTimeout(() => ws.socket.destroy(), WS_REGISTER_TIMEOUT_MS);
      if (registerTimer.unref) registerTimer.unref();
      let unregisteredBytes = 0;
      const limitUnregistered = (chunk) => {
        unregisteredBytes += chunk.length;
        if (!entry && unregisteredBytes > WS_UNREGISTERED_MAX_BYTES) ws.socket.destroy();
      };
      ws.socket.on('data', limitUnregistered);

      // Every client answers pings. One that ignored two of them is gone, even if its network never said so:
      // keeping it would let calls time out one by one against a folder that still looks connected.
      let unanswered = 0;
      ws.socket.on('data', () => (unanswered = 0));
      const hb = setInterval(() => {
        if (unanswered >= 2) return ws.socket.destroy();
        unanswered += 1;
        ws.ping('hb');
      }, heartbeatMs);
      if (hb.unref) hb.unref();

      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (msg?.type === 'register_workspace') {
          // One folder per connection: a second name would outlive the connection in the list.
          if (entry) return;
          const owner = resolveOwner(msg.token || msg.inviteCode || '');
          if (!owner) {
            ws.sendJSON({ type: 'register_error', error: 'Invalid token or invite code.' });
            return ws.close(1008, 'Invalid auth');
          }
          const name = String(msg.name ?? '').trim() || 'project';
          const compositeKey = `${owner}:${name}`;

          remoteWorkspaces.get(compositeKey)?.ws.close(WS_REPLACED, 'replaced_by_reconnect');

          entry = { owner, name, ws, pendingRpc: new Map() };
          clearTimeout(registerTimer);
          ws.socket.off('data', limitUnregistered);
          remoteWorkspaces.set(compositeKey, entry);
          ws.sendJSON({ type: 'registered', owner, name });
          return;
        }
        if (msg?.type === 'rpc_response') {
          const pending = entry?.pendingRpc.get(msg.id);
          if (!pending) return;
          entry.pendingRpc.delete(msg.id);
          if (msg.error) pending.reject(new Error(msg.error));
          else pending.resolve(msg.result);
        }
      });

      ws.on('close', () => {
        clearInterval(hb);
        clearTimeout(registerTimer);
        if (!entry) return;
        const compositeKey = `${entry.owner}:${entry.name}`;
        if (remoteWorkspaces.get(compositeKey) === entry) remoteWorkspaces.delete(compositeKey);
        for (const pending of entry.pendingRpc.values()) {
          pending.reject(new Error(`The remote folder "${entry.name}" disconnected before answering. Check the files before trying again.`));
        }
        entry.pendingRpc.clear();
      });
    }
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    const onListen = () => {
      startSpaceGc();
      spaceGcTimer = setInterval(startSpaceGc, spaceGcIntervalMs);
      if (spaceGcTimer.unref) spaceGcTimer.unref();
      resolve({
        server,
        port: server.address().port,
        authMode,
        localOnly,
        close: async () => {
          clearInterval(spaceGcTimer);
          limiter.close();
          store.close();
          for (const w of remoteWorkspaces.values()) w.ws.close(1000, 'shutdown');
          await Promise.all([new Promise((done) => server.close(done)), spaceGc]);
        }
      });
    };
    if (host) server.listen(port, host, onListen);
    else server.listen(port, onListen);
  });
}
