import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBridgeServer } from '../src/server.js';
import { connectWorkspace } from '../src/connector.js';
import { connectWebSocket } from '../src/ws.js';
import { PersistentMissionStore } from '../src/store.js';
import { deleteDirFile, listDirFiles, readDirFile, searchDirFiles, writeDirFile } from '../src/fs-ops.js';
import { RateLimiter, clientAddress } from '../src/ratelimit.js';
import {
  TrustAuthority,
  buildTrustProfile,
  canonicalJson,
  computeTrustScore,
  hashDeliverable,
  normalizeAgentId
} from '../src/trust.js';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sibidi-hardening-'));
const usersRaw = 'alice:tok_alice,bob:tok_bob';
const alice = { token: 'tok_alice' };
const bob = { token: 'tok_bob' };
const HOUR = 3_600_000;
const MB = 1024 * 1024;

/** Each test gets its own state file and workspaces folder. */
function startServer(name, options = {}) {
  const dir = path.join(tmpRoot, name);
  return startBridgeServer({
    port: 0,
    inviteCode: '',
    usersRaw: '',
    stateFile: path.join(dir, 'state.json'),
    workspacesRoot: path.join(dir, 'workspaces'),
    publicDir: path.join(dir, 'public'),
    ...options
  });
}

const urlOf = (srv) => `http://localhost:${srv.port}`;

function post(url, body, { token = '', ip = '', route = '/mcp' } = {}) {
  return fetch(`${url}${route}${token ? `?token=${token}` : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(ip ? { 'X-Forwarded-For': ip } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
}

const ping = (id = 1) => ({ jsonrpc: '2.0', id, method: 'ping' });
const toolCall = (name, args, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

async function callRaw(url, name, args, opts) {
  const res = await post(url, toolCall(name, args), opts);
  assert.equal(res.status, 200);
  const { result } = await res.json();
  return { isError: Boolean(result.isError), text: result.content[0].text };
}

async function call(url, name, args, opts) {
  const { isError, text } = await callRaw(url, name, args, opts);
  assert.equal(isError, false, `${name} failed: ${text}`);
  return JSON.parse(text);
}

async function callFails(url, name, args, pattern, opts) {
  const { isError, text } = await callRaw(url, name, args, opts);
  assert.equal(isError, true, `${name} should have failed, got: ${text}`);
  assert.match(text, pattern);
}

const getJson = async (url) => (await fetch(url)).json();
const rateLimitedCount = async (url) => (await getJson(`${url}/metrics`)).rateLimitedCount;

async function waitFor(condition, message, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function assertLimited(res) {
  assert.equal(res.status, 429);
  const retryAfter = Number(res.headers.get('retry-after'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1, `Retry-After: ${res.headers.get('retry-after')}`);
  return { retryAfter, body: await res.json() };
}

function upgrade(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      port,
      host: '127.0.0.1',
      path: '/ws/host',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...headers
      }
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: 101, headers: res.headers });
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ status: res.statusCode, headers: res.headers });
    });
    req.on('error', reject);
    req.end();
  });
}

const tests = {
  async 'limiter: sliding window, exact Retry-After, bounded memory'() {
    let now = 0;
    const create = (limit, options = {}) =>
      new RateLimiter({ limits: { a: limit, b: limit, off: 0 }, windowMs: 60_000, now: () => now, ...options });

    const limiter = create(10);
    for (let i = 0; i < 10; i++) assert.equal(limiter.hit('a', ['x']), 0);
    assert.ok(limiter.hit('a', ['x']) > 0);
    assert.equal(limiter.hit('a', ['y']), 0, 'clients are independent');
    assert.equal(limiter.hit('b', ['x']), 0, 'endpoints are independent');
    for (let i = 0; i < 100; i++) assert.equal(limiter.hit('off', ['x']), 0, 'a limit of 0 is off');

    // A fixed window would allow a second full burst right after the boundary.
    now = 61_000;
    let burst = 0;
    while (limiter.hit('a', ['x']) === 0) burst += 1;
    assert.ok(burst <= 1, `${burst} requests passed just after the window boundary`);

    // Whatever the history, waiting for Retry-After is always enough, and refused retries never extend it.
    for (const [used, at, cost] of [[10, 0, 1], [10, 59_000, 1], [7, 30_000, 5], [10, 20_000, 10], [3, 5_000, 99]]) {
      const fresh = create(10);
      now = 0;
      fresh.hit('a', ['x'], 4);
      now = at;
      fresh.hit('a', ['x'], used - 4 > 0 ? used - 4 : 1);
      const wait = fresh.hit('a', ['x'], cost);
      if (wait === 0) continue;
      for (let i = 0; i < 50; i++) fresh.hit('a', ['x'], cost);
      now = at + Math.max(0, wait - 2) * 1000;
      if (wait > 2) assert.ok(fresh.hit('a', ['x'], cost) > 0, `allowed too early (used ${used}, at ${at})`);
      now = at + wait * 1000;
      assert.equal(fresh.hit('a', ['x'], cost), 0, `still refused after Retry-After (used ${used}, at ${at})`);
    }

    // Two clients on one request: refused if either is over, and then neither is charged.
    const pair = create(2);
    now = 0;
    pair.hit('a', ['ip'], 2);
    for (let i = 0; i < 5; i++) assert.ok(pair.hit('a', ['ip', 'user']) > 0);
    assert.equal(pair.hit('a', ['user'], 2), 0);

    const many = create(5, { maxBuckets: 1000 });
    for (let i = 0; i < 5000; i++) many.hit('a', [`client-${i}`]);
    assert.equal(many.buckets.size, 1000, 'a flood of addresses cannot grow the map without bound');
    now = 60_000;
    many.hit('a', ['recent']);
    now = 120_000;
    many.sweep();
    assert.deepEqual([...many.buckets.keys()], ['a|recent'], 'the sweep removes stale buckets only');
    [limiter, pair, many].forEach((l) => l.close());

    const live = new RateLimiter({ limits: { a: 5 }, windowMs: 40 });
    live.hit('a', ['x']);
    await waitFor(() => live.buckets.size === 0, 'the sweep must run on its own');
    live.close();
  },

  async 'client address: forwarded headers count only when our own proxy wrote them'() {
    const address = (peer, forwarded, proxies) =>
      clientAddress({ socket: { remoteAddress: peer }, headers: { 'x-forwarded-for': forwarded } }, proxies);
    const cases = [
      ['direct visitor', ['203.0.113.7'], '203.0.113.7'],
      ['direct visitor forging the header', ['203.0.113.7', '198.51.100.1'], '203.0.113.7'],
      ['behind Caddy in Docker', ['::ffff:172.18.0.3', '203.0.113.7'], '203.0.113.7'],
      ['forged entry, then the one our proxy added', ['10.0.0.2', '198.51.100.1, 203.0.113.7'], '203.0.113.7'],
      ['two proxies', ['10.0.0.2', '198.51.100.1, 203.0.113.7, 192.0.2.9', 2], '203.0.113.7'],
      ['fewer entries than proxies', ['10.0.0.2', '203.0.113.7', 3], '203.0.113.7'],
      ['trust turned off', ['10.0.0.2', '203.0.113.7', 0], '10.0.0.2'],
      ['garbage in the header', ['127.0.0.1', 'unknown, <script>'], '127.0.0.1'],
      ['no header', ['::1'], '0:0:0:0::/64'],
      ['IPv6 visitor', ['2001:db8:1:2:aaaa::1'], '2001:db8:1:2::/64'],
      ['same IPv6 customer, other address', ['2001:db8:1:2:ffff:1:2:3'], '2001:db8:1:2::/64'],
      ['IPv6 through a proxy', ['fe80::1%eth0', '2001:db8::5'], '2001:db8:0:0::/64'],
      ['closed socket', [undefined], 'unknown']
    ];
    for (const [what, args, expected] of cases) assert.equal(address(...args), expected, what);
  },

  async 'rate limiting: 429 with Retry-After on every protected endpoint, counted in /metrics'() {
    const limits = { mcp: 5, trust: 3, verify: 2, ws: 2 };
    const srv = await startServer('limits', { usersRaw, rateLimits: { limits, windowMs: 60_000 } });
    const url = urlOf(srv);
    try {
      assert.equal(await rateLimitedCount(url), 0);
      for (let i = 0; i < limits.mcp; i++) assert.equal((await post(url, ping(), { ip: '203.0.113.1' })).status, 200);
      const mcp = await assertLimited(await post(url, ping(), { ip: '203.0.113.1' }));
      assert.equal(mcp.body.jsonrpc, '2.0');
      assert.match(mcp.body.error.message, /Too many requests\. Retry in \d+ seconds\./);
      assert.ok(mcp.retryAfter <= 120);
      await assertLimited(await post(url, ping(), { ip: '203.0.113.1', route: '/' }));
      await assertLimited(await post(url, 'a'.repeat(5 * MB), { ip: '203.0.113.1' }));
      assert.equal(await rateLimitedCount(url), 3);
      assert.equal((await post(url, ping(), { ip: '203.0.113.2' })).status, 200, 'other visitors are unaffected');

      // A batch costs as many requests as it holds, and runs completely or not at all.
      const create = (id) => toolCall('create_key', { mission: 'x' }, id);
      const before = (await getJson(`${url}/metrics`)).keysCreated;
      await assertLimited(await post(url, [1, 2, 3, 4, 5, 6].map(create), { ip: '203.0.113.3', ...alice }));
      assert.equal((await getJson(`${url}/metrics`)).keysCreated, before);

      // A user keeps one allowance however many addresses they use, and a valid token does not lift the IP limit.
      const statuses = [];
      for (let i = 0; i < 6; i++) statuses.push((await post(url, ping(), { ip: `198.51.100.${i}`, ...bob })).status);
      assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429]);
      await assertLimited(await post(url, ping(), { ip: '203.0.113.1', ...alice }));

      const limitedGet = async (route, allowed) => {
        for (let i = 0; i < allowed; i++) assert.equal((await fetch(`${url}${route}`)).status, 200);
        return assertLimited(await fetch(`${url}${route}`));
      };
      assert.match((await limitedGet('/v1/trust/claude-code', limits.trust)).body.error, /Too many requests/);
      await limitedGet('/mcp', limits.mcp);
      assert.equal((await post(url, ping())).status, 200, 'GET requests must not use up the POST allowance');

      const verify = () => post(url, { receipt: {} }, { route: '/v1/trust/verify' });
      for (let i = 0; i < limits.verify; i++) assert.equal((await verify()).status, 200);
      assert.equal('valid' in (await assertLimited(await verify())).body, false, 'an unchecked receipt is not "invalid"');

      for (let i = 0; i < limits.ws; i++) assert.equal((await upgrade(srv.port)).status, 101);
      const count = await rateLimitedCount(url);
      const refused = await upgrade(srv.port);
      assert.equal(refused.status, 429);
      assert.ok(Number(refused.headers['retry-after']) >= 1);
      assert.equal(await rateLimitedCount(url), count + 1);

      for (let i = 0; i < 50; i++) assert.equal((await fetch(`${url}/health`)).status, 200, 'health checks are never limited');
    } finally {
      // The WebSocket clients above vanished without a closing handshake; they must not hold up the shutdown.
      const closed = srv.close().then(() => 'closed');
      assert.equal(await Promise.race([closed, new Promise((r) => setTimeout(r, 3000, 'hanging'))]), 'closed');
    }
  },

  async 'rate limiting: clients recover, and settings with a typo stop the server'() {
    const srv = await startServer('recover', { rateLimits: { limits: { mcp: 3 }, windowMs: 400 } });
    const url = urlOf(srv);
    try {
      for (let i = 0; i < 3; i++) await post(url, ping());
      const { retryAfter } = await assertLimited(await post(url, ping()));
      assert.equal(retryAfter, 1);
      await new Promise((r) => setTimeout(r, retryAfter * 1000));
      assert.equal((await post(url, ping())).status, 200);
    } finally {
      await srv.close();
    }

    const dir = path.join(tmpRoot, 'typo');
    const settings = {
      SIBIDI_RATE_LIMIT_MCP: 'abc',
      SIBIDI_RATE_LIMIT_TRUST: '-1',
      SIBIDI_RATE_LIMIT_WINDOW_SECONDS: '0',
      SIBIDI_MAX_WORKSPACE_MB: '50MB',
      SIBIDI_WORKSPACE_GRACE_MINUTES: 'never',
      SIBIDI_TRUSTED_PROXIES: 'yes'
    };
    for (const [name, value] of Object.entries(settings)) {
      process.env[name] = value;
      try {
        await assert.rejects(async () => startServer('typo'), new RegExp(`${name} must be a number`));
      } finally {
        delete process.env[name];
      }
    }
    assert.equal(fs.existsSync(dir), false, 'a refused start must leave nothing behind');

    process.env.SIBIDI_RATE_LIMIT_MCP = '2';
    try {
      const limited = await startServer('from-env');
      await post(urlOf(limited), ping());
      await post(urlOf(limited), ping());
      await assertLimited(await post(urlOf(limited), ping()));
      await limited.close();
    } finally {
      delete process.env.SIBIDI_RATE_LIMIT_MCP;
    }
  },

  async 'workspace cleanup: expired and sealed folders go, everything else stays'() {
    const dir = path.join(tmpRoot, 'gc');
    const root = path.join(dir, 'workspaces');
    const outside = path.join(dir, 'outside');
    const now = Date.now();
    const keyOf = (name) => `sb_${name.padEnd(16, '0')}`;
    const folderOf = (name) => path.join(root, 'default', keyOf(name));
    const makeFolder = (folder, ageMs = 0) => {
      fs.mkdirSync(path.join(folder, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(folder, 'file.txt'), 'content');
      fs.writeFileSync(path.join(folder, 'sub', 'deep.txt'), 'content');
      const time = new Date(now - ageMs);
      fs.utimesSync(folder, time, time);
    };
    const missions = [];
    const addMission = (name, { ageMs = 0, localDir = folderOf(name), ...fields }) => {
      makeFolder(localDir, ageMs);
      missions.push({ key: keyOf(name), owner: 'default', mission: 'x', localDir, expiresAt: now + HOUR, ...fields });
    };
    addMission('active', { status: 'CLAIMED', ageMs: 30 * 24 * HOUR });
    addMission('delivered', { status: 'DELIVERED', ageMs: 30 * 24 * HOUR });
    addMission('expired', { status: 'CLAIMED', expiresAt: now - 2 * HOUR });
    addMission('justexpired', { status: 'CLAIMED', expiresAt: now - 1000 });
    addMission('sealed', { status: 'VERIFIED', verifiedAt: now - 2 * HOUR });
    addMission('justsealed', { status: 'VERIFIED', verifiedAt: now - 1000 });
    // A state file is not proof that a path is ours to delete.
    const elsewhere = path.join(dir, 'my-project');
    addMission('elsewhere', { status: 'CLAIMED', expiresAt: now - 2 * HOUR, localDir: elsewhere });
    // Keys of another server that shares the directory.
    makeFolder(folderOf('foreign'));
    makeFolder(folderOf('foreignold'), 26 * HOUR);
    const notAKey = path.join(root, 'default', 'documents');
    makeFolder(notAKey, 365 * 24 * HOUR);
    makeFolder(outside);
    fs.symlinkSync(outside, path.join(folderOf('expired'), 'link'), 'junction');
    fs.symlinkSync(outside, folderOf('linkedfolder'), 'junction');
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 2, missions }));

    const logs = [];
    const originalLog = console.log;
    console.log = (line) => logs.push(line);
    let srv = await startServer('gc');
    try {
      await waitFor(() => logs.length > 0, 'the cleanup must run at startup');
      for (const name of ['expired', 'sealed', 'foreignold']) assert.equal(fs.existsSync(folderOf(name)), false, name);
      for (const name of ['active', 'delivered', 'justexpired', 'justsealed', 'foreign', 'linkedfolder']) {
        assert.equal(fs.existsSync(path.join(folderOf(name), 'sub', 'deep.txt')), true, `${name} must be kept`);
      }
      for (const folder of [notAKey, elsewhere, outside]) {
        assert.equal(fs.readFileSync(path.join(folder, 'sub', 'deep.txt'), 'utf8'), 'content', folder);
      }
      assert.match(logs[0], /^\[Sibidi\] Removed 3 shared folder\(s\)/);
      assert.doesNotMatch(logs.join(), /sb_/, 'keys must not reach the logs');
      assert.equal((await call(urlOf(srv), 'read_file', { key: keyOf('active'), path: 'sub/deep.txt' })).content, 'content');
      assert.equal((await call(urlOf(srv), 'check_key', { key: keyOf('sealed') })).status, 'VERIFIED');
      await srv.close();

      // While running: a key that expires loses its folder, a connected PC folder never does.
      const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
      state.missions.find((m) => m.key === keyOf('delivered')).expiresAt = Date.now() + 700;
      fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
      srv = await startServer('gc', { workspaceGraceMs: 0, spaceGcIntervalMs: 50 });
      const url = urlOf(srv);
      const conn = await connectWorkspace({ hubUrl: url, dir: elsewhere, name: 'pc', autoReconnect: false });
      try {
        const { key } = await call(url, 'create_key', { mission: 'x', workspace: 'pc' });
        await call(url, 'open_key', { key });
        await call(url, 'deliver', { key, summary: 'done' });
        await call(url, 'check_key', { key, mark_verified: true });
        await waitFor(() => !fs.existsSync(folderOf('justsealed')), 'sealed folders go once the grace period is over');
        assert.equal(fs.existsSync(folderOf('delivered')), true, 'still valid at this point');
        await waitFor(() => !fs.existsSync(folderOf('delivered')), 'a key expiring at runtime must be cleaned up');
        assert.equal(fs.existsSync(path.join(elsewhere, 'sub', 'deep.txt')), true, 'connected folders are never touched');
        assert.equal((await call(url, 'read_file', { key: keyOf('active'), path: 'file.txt' })).content, 'content');
        assert.equal(fs.existsSync(folderOf('foreign')), true);
      } finally {
        conn.close();
      }
    } finally {
      console.log = originalLog;
      await srv.close();
    }
  },

  async 'storage quota: oversized writes are refused cleanly, existing files survive'() {
    const quotaError = /^Error \(write_file\): Workspace storage quota exceeded \(limit: 1 MB\)/;
    const options = { maxWorkspaceMb: 1, rateLimits: { limits: {} } };
    let srv = await startServer('quota', options);
    let url = urlOf(srv);
    const write = (key, file, size, char = 'a') => ({ key, path: file, content: char.repeat(size) });
    const stored = () => JSON.parse(fs.readFileSync(path.join(tmpRoot, 'quota', 'state.json'), 'utf8')).missions[0];
    try {
      const { key } = await call(url, 'create_key', { mission: 'x' });
      const { localDir } = stored();
      await call(url, 'write_file', write(key, 'a.bin', 0.6 * MB));
      await callFails(url, 'write_file', write(key, 'new/b.bin', 0.6 * MB), quotaError);
      assert.deepEqual(fs.readdirSync(localDir), ['a.bin'], 'a refused write must leave nothing behind');

      // Replacing a file only counts the difference.
      await call(url, 'write_file', write(key, 'a.bin', 0.9 * MB, 'b'));
      await callFails(url, 'write_file', write(key, 'a.bin', 1.1 * MB, 'c'), quotaError);
      assert.equal(fs.readFileSync(path.join(localDir, 'a.bin'), 'utf8'), 'b'.repeat(0.9 * MB));
      assert.deepEqual(stored().changedFiles, ['a.bin']);

      const other = await call(url, 'create_key', { mission: 'y' });
      await call(url, 'write_file', write(other.key, 'a.bin', 0.9 * MB));

      await srv.close();
      srv = await startServer('quota', options);
      url = urlOf(srv);
      await callFails(url, 'write_file', write(key, 'b.bin', 0.6 * MB), quotaError);
      await call(url, 'delete_file', { key, path: 'a.bin' });
      await call(url, 'write_file', write(key, 'b.bin', 0.6 * MB));
      await call(url, 'delete_file', { key, path: 'b.bin' });

      // Empty files and folders take space too: 1 MB is 256 disk blocks.
      await callFails(url, 'write_file', write(key, `${'d/'.repeat(300)}x`, 0), quotaError);
      let accepted = 0;
      for (let batch = 0; batch < 3; batch++) {
        const calls = Array.from({ length: 100 }, (_, i) => toolCall('write_file', write(key, `tiny/${batch}-${i}`, 0), i));
        accepted += (await (await post(url, calls)).json()).filter((r) => !r.result.isError).length;
      }
      assert.equal(accepted, 255, '256 blocks minus the folder itself');

      // The user's own disk is not ours to ration.
      const pcDir = path.join(tmpRoot, 'quota', 'pc');
      fs.mkdirSync(pcDir);
      const conn = await connectWorkspace({ hubUrl: url, dir: pcDir, name: 'pc', autoReconnect: false });
      const remote = await call(url, 'create_key', { mission: 'z', workspace: 'pc' });
      await call(url, 'write_file', write(remote.key, 'big.bin', 1.5 * MB));
      assert.equal(fs.statSync(path.join(pcDir, 'big.bin')).size, 1.5 * MB);
      conn.close();
    } finally {
      await srv.close();
    }
  },

  async 'anti-gaming: only a proven third party earns full credit'() {
    const stateFile = path.join(tmpRoot, 'gaming', 'state.json');
    let srv = await startServer('gaming', { usersRaw });
    let url = urlOf(srv);
    const verified = async (agent, worker, { redeliver } = {}) => {
      const { key } = await call(url, 'create_key', { mission: 'x' }, alice);
      await call(url, 'open_key', { key, agent_name: agent }, worker);
      await call(url, 'deliver', { key, summary: 'done' }, worker);
      if (redeliver) await call(url, 'deliver', { key, summary: 'done' }, redeliver);
      return (await call(url, 'check_key', { key, mark_verified: true }, alice)).receipt;
    };
    const identity = ({ issuer_user, worker_user, is_self_verified }) => [issuer_user, worker_user, is_self_verified];
    const counts = (p) => [
      p.verified_count,
      p.third_party_verified_count,
      p.self_verified_count,
      p.unattributed_verified_count
    ];
    const profile = (agent) => getJson(`${url}/v1/trust/${agent}`);
    const isValid = async (receipt) => (await (await post(url, { receipt }, { route: '/v1/trust/verify' })).json()).valid;
    try {
      const honest = await verified('honest', bob);
      assert.deepEqual(identity(honest), ['alice', 'bob', false]);
      assert.deepEqual(identity(await verified('selfie', alice)), ['alice', 'alice', true]);
      // Leaving out the token, or using a wrong one, must not pass for independence.
      assert.deepEqual(identity(await verified('sneaky', {})), ['alice', null, false]);
      assert.deepEqual(identity(await verified('sneaky', { token: 'wrong' })), ['alice', null, false]);
      // Nor does a third party who only opened the key, when someone unknown delivered in the end.
      assert.deepEqual(identity(await verified('sneaky', bob, { redeliver: {} })), ['alice', null, false]);

      assert.deepEqual(counts(await profile('honest')), [1, 1, 0, 0]);
      assert.deepEqual(counts(await profile('selfie')), [1, 0, 1, 0]);
      assert.deepEqual(counts(await profile('sneaky')), [3, 0, 0, 3]);
      assert.equal((await profile('honest')).trust_score, computeTrustScore({ verifiedCount: 1, avgFilesRead: 0 }));
      assert.ok((await profile('honest')).trust_score >= 5 * (await profile('selfie')).trust_score);

      // The identity fields are signed like the rest.
      const { issuer_user, worker_user, is_self_verified, ...stripped } = await verified('selfie', alice);
      const selfie = { ...stripped, issuer_user, worker_user, is_self_verified };
      assert.equal(await isValid(selfie), true);
      for (const change of [{ worker_user: 'bob' }, { issuer_user: 'bob' }, { is_self_verified: false }, { worker_user: undefined }]) {
        assert.equal(await isValid({ ...selfie, ...change }), false, JSON.stringify(change));
      }
      assert.equal(await isValid(stripped), false, 'the identity cannot be cut off to look like an older receipt');

      // Receipts from before the identity fields stay valid, but prove no third party.
      await srv.close();
      const { privateKey } = new TrustAuthority({ keyFile: path.join(path.dirname(stateFile), 'trust-keypair.json') });
      const claims = {
        agent_id: 'veteran',
        deliverable_hash: 'a'.repeat(64),
        filesReadCount: 2,
        handoffCount: 0,
        key: 'sb_from_v22',
        verified_at: '2026-12-01T00:00:00.000Z'
      };
      const signature = crypto.sign(null, Buffer.from(canonicalJson(claims)), privateKey).toString('base64');
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      state.receipts.push({ ...claims, signature });
      fs.writeFileSync(stateFile, JSON.stringify(state));
      srv = await startServer('gaming', { usersRaw });
      url = urlOf(srv);
      assert.equal(await isValid({ ...claims, signature }), true);
      assert.deepEqual(counts(await profile('veteran')), [1, 0, 0, 1]);
      assert.deepEqual(counts(await profile('honest')), [1, 1, 0, 0], 'identities must survive a restart');
    } finally {
      await srv.close();
    }

    // Without separate accounts nobody can prove to be a third party.
    for (const [name, options, opts, expected] of [
      ['gaming-open', {}, {}, [null, null, true]],
      ['gaming-invite', { inviteCode: 'code' }, { token: 'code' }, ['shared', 'shared', true]]
    ]) {
      const shared = await startServer(name, options);
      try {
        const { key } = await call(urlOf(shared), 'create_key', { mission: 'x' }, opts);
        await call(urlOf(shared), 'open_key', { key, agent_name: 'solo' }, opts);
        await call(urlOf(shared), 'deliver', { key, summary: 'done' }, opts);
        const { receipt } = await call(urlOf(shared), 'check_key', { key, mark_verified: true }, opts);
        assert.deepEqual(identity(receipt), expected, name);
        assert.equal((await getJson(`${urlOf(shared)}/v1/trust/solo`)).self_verified_count, 1);
      } finally {
        await shared.close();
      }
    }
  },

  async 'anti-gaming: volume cannot push self-verified work past 200, third parties still reach the top'() {
    const receipts = (count, fields) =>
      Array.from({ length: count }, () => ({ agent_id: 'bot', filesReadCount: 3, handoffCount: 0, ...fields }));
    const self = { issuer_user: 'alice', worker_user: 'alice', is_self_verified: true };
    const unknown = { issuer_user: 'alice', worker_user: null, is_self_verified: false };
    const third = { issuer_user: 'alice', worker_user: 'bob', is_self_verified: false };
    const score = (...lists) => buildTrustProfile('bot', lists.flat(), 'pem').trust_score;

    let previous = 0;
    for (const count of [1, 10, 25, 100, 20_000]) {
      const current = score(receipts(count, { ...self, filesReadCount: 0 }));
      assert.ok(current >= previous && current <= 200, `${count} self-verified missions scored ${current}`);
      assert.equal(score(receipts(count, { ...unknown, filesReadCount: 0 })), current, 'an unknown worker counts the same');
      previous = current;
    }
    assert.equal(previous, 200);

    for (const count of [1, 10, 100, 20_000]) {
      const expected = computeTrustScore({ verifiedCount: count, avgFilesRead: 3 });
      assert.equal(score(receipts(count, third)), expected, 'third-party work follows the original formula');
    }
    assert.ok(score(receipts(20_000, third)) > 950);

    // Padding a real record with free self-verifications that read nothing barely moves it.
    const real = score(receipts(10, { ...third, filesReadCount: 50 }));
    const padded = score(receipts(10, { ...third, filesReadCount: 50 }), receipts(20_000, { ...self, filesReadCount: 0 }));
    assert.ok(padded >= real && padded - real < 100, `${real} -> ${padded}`);
    assert.equal(score(receipts(5, third), receipts(5, self)), score(receipts(5, self), receipts(5, third)), 'order is irrelevant');
  },

  async 'open mode: only this machine may connect, and never a website'() {
    const body = JSON.stringify(ping());
    const send = (port, headers, address = '127.0.0.1') =>
      new Promise((resolve, reject) => {
        const req = http.request({ host: address, port, path: '/mcp', method: 'POST', headers }, async (res) => {
          let text = '';
          for await (const chunk of res) text += chunk;
          resolve({ status: res.statusCode, text });
        });
        req.on('error', reject);
        req.end(body);
      });
    const lanAddress = Object.values(os.networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal)?.address;

    const srv = await startServer('open-mode');
    try {
      assert.equal((await send(srv.port, {})).status, 200);
      assert.equal((await send(srv.port, { Origin: 'http://localhost:6274' })).status, 200, 'a tool on this machine');
      // DNS rebinding: the website's own domain name points to this machine, so Host and Origin agree.
      const rebinding = { Host: `evil.example:${srv.port}`, Origin: `http://evil.example:${srv.port}` };
      for (const headers of [rebinding, { Origin: 'https://evil.example' }, { Origin: 'null' }]) {
        assert.equal((await send(srv.port, headers)).status, 403, JSON.stringify(headers));
        assert.equal((await upgrade(srv.port, headers)).status, 403, JSON.stringify(headers));
      }
      assert.equal(srv.localOnly, true);
      if (lanAddress) {
        const refused = await send(srv.port, {}, lanAddress);
        assert.equal(refused.status, 403, 'another machine');
        assert.match(refused.text, /BRIDGE_USERS or --invite/);
      }
    } finally {
      await srv.close();
    }

    const shared = await startServer('open-mode-shared', { host: '0.0.0.0' });
    const users = await startServer('open-mode-users', { usersRaw });
    try {
      assert.equal((await send(shared.port, {}, lanAddress)).status, 200, 'an explicit HOST is a decision to share');
      assert.equal((await send(shared.port, { Origin: 'https://evil.example' })).status, 403);
      assert.equal((await send(users.port, { Origin: 'https://client.example' }, lanAddress)).status, 200, 'tokens do the job');
    } finally {
      await Promise.all([shared.close(), users.close()]);
    }
  },

  async 'receipts: a delivery always includes the file changes sent before it'() {
    const srv = await startServer('ordering', { usersRaw });
    const url = urlOf(srv);
    let folder;
    try {
      // In one batch, in order.
      const { key } = await call(url, 'create_key', { mission: 'Batch', target_files: ['a.txt'] }, alice);
      await call(url, 'open_key', { key }, bob);
      const batch = [
        toolCall('write_file', { key, path: 'a.txt', content: 'x' }, 1),
        toolCall('deliver', { key, summary: 'Done' }, 2),
        toolCall('write_file', { key, path: 'late.txt', content: 'x' }, 3)
      ];
      const replies = await (await post(url, batch, bob)).json();
      assert.deepEqual(replies.map((r) => r.id), [1, 2, 3]);
      assert.deepEqual(JSON.parse(replies[1].result.content[0].text).changedFiles, ['a.txt']);
      assert.match(replies[2].result.content[0].text, /already DELIVERED/);
      await call(url, 'check_key', { key, mark_verified: true }, alice);
      const sealed = await call(url, 'check_key', { key }, alice);
      assert.equal(sealed.receipt.deliverable_hash, hashDeliverable(sealed));

      // In separate requests, while a slow PC is still writing.
      folder = await connectWebSocket(`ws://localhost:${srv.port}/ws/host`);
      const requests = [];
      folder.on('message', (raw) => requests.push(JSON.parse(raw)));
      folder.sendJSON({ type: 'register_workspace', name: 'slow', token: 'tok_alice' });
      await waitFor(() => requests.length === 1, 'the folder must register');
      const slow = (await call(url, 'create_key', { mission: 'Slow', target_files: ['a.txt'] }, alice)).key;
      await call(url, 'open_key', { key: slow }, bob);
      const writing = call(url, 'write_file', { key: slow, path: 'a.txt', content: 'x' }, bob);
      await waitFor(() => requests.length === 2, 'the write must reach the folder');
      await callFails(url, 'deliver', { key: slow, summary: 'Done' }, /still in progress/, bob);
      folder.sendJSON({ type: 'rpc_response', id: requests[1].id, result: { ok: true, path: 'a.txt' } });
      await writing;
      assert.deepEqual((await call(url, 'deliver', { key: slow, summary: 'Done' }, bob)).changedFiles, ['a.txt']);
    } finally {
      folder?.close();
      await srv.close();
    }
  },

  async 'connections: folders that disconnect, vanish or misbehave leave nothing behind'() {
    const srv = await startServer('connections', { heartbeatMs: 100 });
    const url = urlOf(srv);
    const connected = async () => (await getJson(`${url}/health`)).connectedWorkspaces;
    const register = async (...names) => {
      const ws = await connectWebSocket(`ws://localhost:${srv.port}/ws/host`);
      ws.on('error', () => {});
      const messages = [];
      ws.on('message', (raw) => messages.push(JSON.parse(raw)));
      for (const name of names) ws.sendJSON({ type: 'register_workspace', name });
      await waitFor(() => messages.length > 0, 'the folder must register');
      return { ws, messages };
    };
    try {
      // A call in progress fails as soon as the folder is gone, instead of waiting for its 30 s timeout.
      const first = await register('first', 'second', 'third');
      assert.equal(await connected(), 1, 'one folder per connection');
      const { key } = await call(url, 'create_key', { mission: 'Disconnect' });
      const startedAt = Date.now();
      const reading = callFails(url, 'read_file', { key, path: 'a.txt' }, /"first" disconnected before answering/);
      await waitFor(() => first.messages.length === 2, 'the call must reach the folder');
      first.ws.socket.destroy();
      await reading;
      assert.ok(Date.now() - startedAt < 5000, 'the call must fail at once');
      assert.equal(await connected(), 0);

      // A machine that lost its network sends nothing, not even a disconnection.
      const healthy = await register('healthy');
      const vanished = await register('vanished');
      vanished.ws.socket.pause();
      const deadline = Date.now() + 5000;
      while ((await connected()) > 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      assert.equal(await connected(), 1, 'a silent folder is dropped, one that answers pings stays');
      vanished.ws.socket.destroy();
      assert.equal(healthy.ws.readyState, 1);

      // A message cut into endless fragments must not fill the memory.
      const flood = await register('flood');
      const fragment = Buffer.alloc(14 + 1024 * 1024);
      fragment[0] = 0x00;
      fragment[1] = 0x80 | 127;
      fragment.writeBigUInt64BE(1024n * 1024n, 2);
      let dropped = false;
      flood.ws.socket.on('close', () => (dropped = true));
      for (let i = 0; i < 20 && !dropped; i++) await new Promise((r) => flood.ws.socket.write(fragment, r));
      await waitFor(() => dropped, 'a message over 16 MB must close the connection');
    } finally {
      await srv.close();
    }

    // Closing the server does not depend on the goodwill of its clients.
    const closing = await startServer('closing');
    const deaf = net.connect({ port: closing.port, host: '127.0.0.1', allowHalfOpen: true });
    deaf.on('error', () => {});
    deaf.write(
      'GET /ws/host HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'
    );
    await new Promise((r) => deaf.once('data', r));
    const message = Buffer.from('{"type":"register_workspace","name":"deaf"}');
    deaf.write(Buffer.concat([Buffer.from([0x81, 0x80 | message.length, 0, 0, 0, 0]), message]));
    await new Promise((r) => deaf.once('data', r));
    const closed = await Promise.race([closing.close().then(() => true), new Promise((r) => setTimeout(r, 5000, false))]);
    deaf.destroy();
    assert.ok(closed, 'close() must not wait for a silent client');
  },

  async 'connector: gives up cleanly when it should, and never leaks a connection'() {
    const sockets = new Set();
    let onUpgrade;
    const fake = http.createServer();
    fake.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
    });
    fake.on('upgrade', (req, socket) => {
      // Node leaves upgraded sockets half-open and unread: without this, the end of a connection goes unnoticed.
      socket.on('end', () => socket.end()).resume();
      onUpgrade(req, socket);
    });
    await new Promise((done) => fake.listen(0, '127.0.0.1', done));
    const fakeUrl = `http://127.0.0.1:${fake.address().port}`;
    const accept = (req) =>
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${crypto
        .createHash('sha1')
        .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64')}\r\n\r\n`;
    const srv = await startServer('connector');
    const events = [];
    const open = (id, options = {}) =>
      connectWorkspace({
        hubUrl: urlOf(srv),
        dir: tmpRoot,
        name: 'same',
        initialRetryMs: 20,
        onStatus: (state) => events.push(`${id}:${state}`),
        ...options
      });
    try {
      await assert.rejects(open(0, { dir: path.join(tmpRoot, 'missing') }), /Folder not found/);

      // The server answers 502 with a body nobody reads, as a proxy does while Sibidi restarts.
      onUpgrade = (req, socket) => socket.write(`HTTP/1.1 502 Bad Gateway\r\nContent-Length: 5000\r\n\r\n${'x'.repeat(5000)}`);
      for (let i = 0; i < 3; i++) await assert.rejects(connectWebSocket(fakeUrl), /HTTP 502/);
      await waitFor(() => sockets.size === 0, 'refused connections must be released');

      // Connected, or not even that, and then silence.
      onUpgrade = (req, socket) => socket.write(accept(req));
      await assert.rejects(open(0, { hubUrl: fakeUrl, registerTimeoutMs: 100 }), /did not confirm/);
      onUpgrade = () => {};
      await assert.rejects(connectWebSocket(fakeUrl, { timeoutMs: 100 }), /Timed out/);
      await waitFor(() => sockets.size === 0, 'abandoned connections must be released');

      // A message sent together with the handshake answer is not lost.
      const hello = Buffer.from('{"type":"hello"}');
      onUpgrade = (req, socket) => socket.write(Buffer.concat([Buffer.from(accept(req)), Buffer.from([0x81, hello.length]), hello]));
      const early = await connectWebSocket(fakeUrl);
      let received = '';
      early.on('message', (raw) => (received = raw));
      await waitFor(() => received === hello.toString(), 'the first message must arrive');
      early.close();

      // Two connectors under one name: the newer one stays, instead of both taking turns forever.
      const older = await open(1);
      const newer = await open(2);
      await waitFor(() => events.includes('1:replaced'), 'the older connector must be told');
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual(events, ['1:connected', '2:connected', '1:replaced']);
      assert.deepEqual([older.isConnected(), newer.isConnected()], [false, true]);
      newer.close();
    } finally {
      for (const socket of sockets) socket.destroy();
      await Promise.all([srv.close(), new Promise((done) => fake.close(done))]);
    }
  },

  'files: a project opened through a link, private subfolders, unusual names'() {
    const real = path.join(tmpRoot, 'files-real');
    const link = path.join(tmpRoot, 'files-link');
    fs.mkdirSync(path.join(real, 'private'), { recursive: true });
    fs.writeFileSync(path.join(real, 'a.txt'), 'needle');
    fs.symlinkSync(real, link, 'junction');
    assert.deepEqual(listDirFiles(link).map((e) => e.path), ['a.txt', 'private']);
    assert.equal(readDirFile(link, 'a.txt').path, 'a.txt');
    assert.equal(searchDirFiles(link, 'needle').matches[0].path, 'a.txt');
    assert.equal(writeDirFile(link, 'sub/b.txt', 'x').path, 'sub/b.txt');
    assert.equal(deleteDirFile(link, 'sub/b.txt').deleted, 'sub/b.txt');

    // Two dots are only a way out when they are the whole name.
    assert.equal(writeDirFile(real, '..notes/c.txt', 'x').path, '..notes/c.txt');
    for (const out of ['..', '../x.txt', 'sub/../../x.txt']) assert.throws(() => writeDirFile(real, out, 'x'), /Access denied/);

    const readdirSync = fs.readdirSync;
    let refused = 'private';
    fs.readdirSync = (dir, ...rest) => {
      if (path.basename(String(dir)) === refused) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return readdirSync(dir, ...rest);
    };
    try {
      assert.ok(listDirFiles(real).some((e) => e.path === 'a.txt'), 'one private subfolder must not hide the project');
      assert.equal(searchDirFiles(real, 'needle').count, 1);
      refused = 'files-real';
      assert.throws(() => listDirFiles(real), /EACCES/, 'the requested folder itself still reports the problem');
      assert.throws(() => searchDirFiles(real, 'needle'), /EACCES/);
    } finally {
      fs.readdirSync = readdirSync;
    }
  },

  'resilience: a failed periodic save, and a very long agent id'() {
    const store = new PersistentMissionStore(path.join(tmpRoot, 'resilience', 'state.json'));
    const tick = store._gcTimer._onTimeout;
    const { error } = console;
    const logged = [];
    try {
      console.error = (line) => logged.push(line);
      store.missions.set('sb_old', { key: 'sb_old', status: 'CREATED', expiresAt: 1 });
      store.save = () => {
        throw Object.assign(new Error("ENOSPC: no space left on device, open 'C:\\secret'"), { code: 'ENOSPC' });
      };
      tick.call(store._gcTimer);
    } finally {
      console.error = error;
      delete store.save;
      store.close();
    }
    assert.deepEqual(logged, ['[Sibidi] Could not save the state file (ENOSPC).']);

    const startedAt = performance.now();
    assert.ok(normalizeAgentId(`a${'-'.repeat(16_000)}a`).length <= 128);
    assert.ok(performance.now() - startedAt < 100, 'one request must not hold the server for half a second');
    assert.equal(normalizeAgentId(' Claude  Code '), 'claude-code');
  },

  'wiring: every environment variable read by the code is documented'() {
    const read = (name) => fs.readFileSync(path.join(projectRoot, name), 'utf8');
    const files = fs.readdirSync(path.join(projectRoot, 'src'), { recursive: true }).filter((name) => name.endsWith('.js'));
    const names = new Set(
      files.flatMap((name) =>
        [...read(path.join('src', name)).matchAll(/process\.env\.([A-Z_]+)|numberSetting\('([A-Z_]+)'/g)].map((m) => m[1] ?? m[2])
      )
    );
    // Kept only so that installations older than version 2.2 keep working.
    assert.ok(names.delete('AGENTBRIDGE_URL'));
    assert.ok(names.size >= 20, `found ${names.size}`);
    const readme = read('README.md');
    for (const name of names) assert.ok(readme.includes(`\`${name}\``), `${name} is missing from README.md`);
  },

  async 'global English: no French left in src/'() {
    const french =
      /[àâäçéèêëîïôöùûüœ«»]|\b(fichiers?|dossiers?|contenu|invalide|inconnue?|introuvable|volumineux|impossible de|supprim\w+|requête|vide|connexion|erreurs?|clés?|aucune?|veuillez|avec|pour|dans|est|sont|les|des|une|accès|projet|\d+ Mo)\b/i;
    const files = fs.readdirSync(path.join(projectRoot, 'src'), { recursive: true }).filter((f) => f.endsWith('.js'));
    assert.ok(files.length >= 8);
    for (const file of files) {
      fs.readFileSync(path.join(projectRoot, 'src', file), 'utf8')
        .split('\n')
        .forEach((line, i) => assert.doesNotMatch(line, french, `src/${file}:${i + 1}`));
    }
    for (const sample of ['Fichier introuvable', 'Handshake WebSocket invalide.', 'Impossible de supprimer', '(> 2 Mo)']) {
      assert.match(sample, french, 'the check itself must recognize French');
    }
  }
};

async function run() {
  // Node exits with 0 when a pending promise can never settle, so a run that stops early must count as failed.
  process.exitCode = 1;
  try {
    for (const [name, test] of Object.entries(tests)) {
      await test();
      console.log(`  ok - ${name}`);
    }
    console.log(`✅ Hardening: ${Object.keys(tests).length} tests passed`);
    process.exitCode = 0;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

run().catch((e) => {
  console.error('❌ Hardening failed:', e);
  process.exit(1);
});
