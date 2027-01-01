import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBridgeServer } from '../src/server.js';
import { connectWorkspace } from '../src/connector.js';
import { RateLimiter, clientAddress } from '../src/ratelimit.js';
import { TrustAuthority, buildTrustProfile, canonicalJson, computeTrustScore } from '../src/trust.js';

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
