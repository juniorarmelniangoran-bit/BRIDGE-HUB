import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCP_TOOLS, VERSION, startBridgeServer, toEnglishError } from '../src/server.js';
import { connectWorkspace } from '../src/connector.js';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sibidi-e2e-'));
const workspacesRoot = path.join(tmpRoot, 'workspaces');
const publicDir = path.join(tmpRoot, 'public');
const usersRaw = 'junior:tok_junior,alex:tok_alex';

async function rpc(url, method, params, { token = '', route = '/mcp' } = {}) {
  const res = await fetch(`${url}${route}${token ? `?token=${encodeURIComponent(token)}` : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  });
  assert.equal(res.status, 200);
  return (await res.json()).result;
}

/** Calls a tool that must succeed and returns its parsed payload. */
async function call(url, name, args = {}, opts = {}) {
  const result = await rpc(url, 'tools/call', { name, arguments: args }, opts);
  assert.ok(!result.isError, `${name} failed: ${result.content[0].text}`);
  return JSON.parse(result.content[0].text);
}

/** Calls a tool that must fail with a message matching the pattern. */
async function callFails(url, name, args, pattern, opts = {}) {
  const result = await rpc(url, 'tools/call', { name, arguments: args }, opts);
  assert.equal(result.isError, true, `${name} should have failed, got: ${result.content[0].text}`);
  assert.match(result.content[0].text, pattern);
}

function rawRequest(port, text, { resetOnReply = false } = {}) {
  return new Promise((resolve) => {
    let reply = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    const timer = setTimeout(() => socket.destroy(), 1500);
    socket.on('data', (chunk) => {
      reply += chunk;
      if (resetOnReply) socket.resetAndDestroy();
      else socket.end();
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(reply.split('\r\n')[0]);
    });
  });
}

async function waitFor(condition, message, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise((r) => setTimeout(r, 40));
  }
}

function makeProject(name, files) {
  const dir = path.join(tmpRoot, name);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  return dir;
}

const tests = {
  async 'multi-user isolation, file tools and auto-reconnect after restart'() {
    const stateFile = path.join(tmpRoot, 'multi', 'state.json');
    const juniorDir = makeProject('junior-bot', { 'index.js': 'console.log("junior secret");\n' });
    const alexDir = makeProject('alex-api', { 'app.js': 'console.log("alex app");\n' });
    let srv = await startBridgeServer({ port: 0, usersRaw, stateFile, workspacesRoot, publicDir });
    const url = `http://localhost:${srv.port}`;
    const connect = (dir, token) =>
      connectWorkspace({ hubUrl: url, dir, name: 'project', token, initialRetryMs: 150, maxRetryMs: 400 });
    const conns = [];
    try {
      await assert.rejects(connect(juniorDir, 'wrong_tok'), /Invalid token/);
      conns.push(await connect(juniorDir, 'tok_junior'), await connect(alexDir, 'tok_alex'));

      await callFails(url, 'list_workspaces', {}, /Access denied/);
      await callFails(url, 'create_key', { mission: 'x' }, /Access denied/);
      await callFails(url, 'create_key', { mission: 'x' }, /Access denied/, { token: 'wrong_tok' });

      const { key, status } = await call(
        url,
        'create_key',
        { mission: 'Add helper.js', from_agent: 'Gemini' },
        { token: 'tok_junior', route: '/' }
      );
      assert.match(key, /^sb_[\w-]{16}$/);
      assert.equal(status, 'CREATED');

      const opened = await call(url, 'open_key', { key, agent_name: 'Antigravity' });
      assert.equal(opened.status, 'CLAIMED');
      assert.deepEqual(opened.files.map((f) => f.path), ['index.js']);
      assert.equal((await call(url, 'search_files', { key, query: 'junior secret' })).count, 1);

      // Same folder name, different user: each one only ever reaches their own files.
      const alex = await call(url, 'create_key', { mission: 'x', workspace: 'project' }, { token: 'tok_alex' });
      const alexOpened = await call(url, 'open_key', { key: alex.key });
      assert.deepEqual(alexOpened.files.map((f) => f.path), ['app.js']);
      await callFails(url, 'read_file', { key: alex.key, path: 'index.js' }, /File not found: index\.js/);
      await callFails(url, 'read_file', { key: alex.key, path: '../junior-bot/index.js' }, /Access denied outside/);

      await call(url, 'write_file', { key, path: 'temp.txt', content: 'to delete' });
      assert.equal(fs.readFileSync(path.join(juniorDir, 'temp.txt'), 'utf8'), 'to delete');
      await call(url, 'delete_file', { key, path: 'temp.txt' });
      assert.equal(fs.existsSync(path.join(juniorDir, 'temp.txt')), false);
      await call(url, 'deliver', { key, summary: 'Test mission done', agent_name: 'Antigravity' });

      const { port } = srv;
      await srv.close();
      srv = await startBridgeServer({ port, usersRaw, stateFile, workspacesRoot, publicDir });
      await waitFor(() => conns.every((c) => c.isConnected()), 'connectors must reconnect after a restart');

      const checked = await call(url, 'check_key', { key });
      assert.equal(checked.status, 'DELIVERED');
      assert.equal(checked.deliverySummary, 'Test mission done');
      assert.deepEqual(checked.changedFiles, ['temp.txt', 'deleted:temp.txt']);
      assert.match((await call(url, 'read_file', { key, path: 'index.js' })).content, /junior secret/);
    } finally {
      conns.forEach((c) => c.close());
      await srv.close();
    }
  },

  async 'target_files: open_key returns the scope without scanning the repository'() {
    const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`lib/mod${i}.js`, `// ${i}\n`]));
    const dir = makeProject('big-repo', { ...many, 'src/auth.js': 'export const auth = 1;\n' });
    const srv = await startBridgeServer({
      port: 0,
      usersRaw,
      stateFile: path.join(tmpRoot, 'scope', 'state.json'),
      workspacesRoot,
      publicDir
    });
    const url = `http://localhost:${srv.port}`;
    const conn = await connectWorkspace({ hubUrl: url, dir, name: 'big', token: 'tok_junior', autoReconnect: false });
    const owner = { token: 'tok_junior' };
    try {
      const { key } = await call(
        url,
        'create_key',
        {
          mission: 'Fix auth',
          context: 'ESM only',
          target_files: ['src/auth.js', '.\\src\\auth.js', 'src/new.js'],
          deliverable: 'auth exports 2',
          model_hint: 'sonnet',
          verification_cmd: 'npm test'
        },
        owner
      );
      const unscoped = await call(url, 'create_key', { mission: 'Explore' }, owner);
      assert.ok((await call(url, 'open_key', { key: unscoped.key })).files.length > 60);

      const opened = await call(url, 'open_key', { key, agent_name: 'Cursor' });
      assert.deepEqual(opened.files.map((f) => f.path), ['src/auth.js', 'src/new.js']);
      assert.deepEqual(opened.target_files, ['src/auth.js', 'src/new.js']);
      assert.equal(opened.deliverable, 'auth exports 2');
      assert.equal(opened.model_hint, 'sonnet');
      assert.equal(opened.verification_cmd, 'npm test');
      assert.doesNotMatch(JSON.stringify(opened), /mod\d+\.js/);

      // With the folder offline any listing would fail, so success proves no scan is attempted.
      conn.close();
      await waitFor(() => !conn.isConnected(), 'connector must close');
      await callFails(url, 'open_key', { key: unscoped.key }, /disconnected/);
      assert.equal((await call(url, 'open_key', { key, agent_name: 'Cursor' })).files.length, 2);

      for (const bad of ['../secret.txt', 'a/../../b', '/etc/passwd', 'C:\\Windows\\win.ini', '']) {
        await callFails(url, 'create_key', { mission: 'x', target_files: [bad] }, /target_files/, owner);
      }
      await callFails(url, 'create_key', { mission: 'x', target_files: 'src/a.js' }, /array of strings/, owner);
      await callFails(url, 'create_key', { mission: '  ' }, /"mission" is required/, owner);
    } finally {
      conn.close();
      await srv.close();
    }
  },

  async 'checkpoint_key: three agents share one key across a server restart'() {
    const options = { usersRaw, stateFile: path.join(tmpRoot, 'relay', 'state.json'), workspacesRoot, publicDir };
    let srv = await startBridgeServer({ port: 0, ...options });
    let url = `http://localhost:${srv.port}`;
    const owner = { token: 'tok_junior' };
    try {
      const { key } = await call(url, 'create_key', { mission: 'Build the parser' }, owner);

      // Every transition that skips a state is refused.
      await callFails(url, 'checkpoint_key', { key, progress_summary: 'x' }, /state CREATED/);
      await callFails(url, 'deliver', { key, summary: 'x' }, /open_key first/);
      await callFails(url, 'check_key', { key, mark_verified: true }, /state CREATED/, owner);

      const first = await call(url, 'open_key', { key, agent_name: 'Claude Code' });
      assert.equal(first.checkpoint, null);
      await call(url, 'write_file', { key, path: 'lexer.js', content: 'export {};' });
      await call(url, 'read_file', { key, path: 'lexer.js' });
      await callFails(url, 'checkpoint_key', { key }, /"progress_summary" is required/);
      const saved = await call(url, 'checkpoint_key', {
        key,
        agent_name: 'Claude Code',
        progress_summary: 'Lexer done, chose recursive descent',
        modified_files: ['lexer.js'],
        next_steps: 'Write parser.js'
      });
      assert.equal(saved.status, 'CHECKPOINTED');
      assert.equal(saved.handoffCount, 1);
      await callFails(url, 'check_key', { key, mark_verified: true }, /state CHECKPOINTED/, owner);

      await srv.close();
      srv = await startBridgeServer({ port: 0, ...options });
      url = `http://localhost:${srv.port}`;
      assert.equal((await call(url, 'check_key', { key })).status, 'CHECKPOINTED');

      const second = await call(url, 'open_key', { key, agent_name: 'Gemini' });
      assert.equal(second.status, 'CLAIMED');
      assert.equal(second.checkpoint.agent_name, 'Claude Code');
      assert.equal(second.checkpoint.progress_summary, 'Lexer done, chose recursive descent');
      assert.deepEqual(second.checkpoint.modified_files, ['lexer.js']);
      assert.equal(second.checkpoint.next_steps, 'Write parser.js');
      assert.deepEqual(second.changed_files, ['lexer.js']);
      assert.equal((await call(url, 'read_file', { key, path: 'lexer.js' })).content, 'export {};');
      await call(url, 'write_file', { key, path: 'parser.js', content: 'export {};' });
      await call(url, 'checkpoint_key', { key, progress_summary: 'Parser done', next_steps: ['Add tests', 'Deliver'] });

      const third = await call(url, 'open_key', { key, agent_name: 'Cursor' });
      assert.equal(third.handoffCount, 2);
      assert.equal(third.checkpoint.agent_name, 'Gemini');
      assert.deepEqual(third.checkpoint.next_steps, ['Add tests', 'Deliver']);
      const delivered = await call(url, 'deliver', { key, summary: 'All done', agent_name: 'Cursor' });
      assert.equal(delivered.status, 'DELIVERED');
      assert.equal(delivered.filesReadCount, 2);

      // Delivered work is frozen until the mission is reopened; the reviewer's reads are not billed to the worker.
      await callFails(url, 'write_file', { key, path: 'parser.js', content: 'late edit' }, /already DELIVERED/);
      await callFails(url, 'delete_file', { key, path: 'parser.js' }, /already DELIVERED/);
      await call(url, 'read_file', { key, path: 'parser.js' });
      const checked = await call(url, 'check_key', { key });
      assert.equal(checked.workerAgent, 'Cursor');
      assert.equal(checked.filesReadCount, 2);
      assert.equal(checked.handoffCount, 2);
      assert.equal(checked.checkpoints.length, 2);

      assert.equal((await call(url, 'open_key', { key, agent_name: 'Cursor' })).status, 'CLAIMED');
      await call(url, 'write_file', { key, path: 'parser.js', content: 'reworked' });
    } finally {
      await srv.close();
    }
  },

  async 'legacy ab_ keys from a v2.1 state file keep working'() {
    const stateFile = path.join(tmpRoot, 'legacy', 'state.json');
    const localDir = makeProject('legacy-ws', { 'old.txt': 'v2.1 content' });
    const legacy = (key, status, extra = {}) => ({
      key,
      owner: 'default',
      mission: 'Old mission',
      context: '',
      fromAgent: 'Gemini',
      workerAgent: null,
      remoteWorkspaceKey: null,
      remoteWorkspaceName: null,
      localDir,
      status,
      changedFiles: [],
      deliverySummary: null,
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      ...extra
    });
    const missions = [
      legacy('ab_pendingAAAAAAAA', 'pending'),
      legacy('ab_progressAAAAAAA', 'in_progress', { workerAgent: 'Cursor' }),
      legacy('ab_deliveredAAAAAA', 'delivered', { workerAgent: 'Cursor', deliverySummary: 'Done before the upgrade' }),
      legacy('ab_expiredAAAAAAAA', 'pending', { expiresAt: Date.now() - 1 })
    ];
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, savedAt: Date.now(), missions }));
    const srv = await startBridgeServer({ port: 0, stateFile, workspacesRoot, publicDir });
    const url = `http://localhost:${srv.port}`;
    try {
      const statusOf = async (key) => (await call(url, 'check_key', { key })).status;
      assert.equal(await statusOf('ab_pendingAAAAAAAA'), 'CREATED');
      assert.equal(await statusOf('ab_progressAAAAAAA'), 'CLAIMED');
      assert.equal(await statusOf('ab_deliveredAAAAAA'), 'DELIVERED');
      await callFails(url, 'check_key', { key: 'ab_expiredAAAAAAAA' }, /not found or expired/);

      const key = 'ab_pendingAAAAAAAA';
      assert.deepEqual((await call(url, 'open_key', { key, agent_name: 'Codex' })).files.map((f) => f.path), ['old.txt']);
      assert.equal((await call(url, 'read_file', { key, path: 'old.txt' })).content, 'v2.1 content');
      await call(url, 'checkpoint_key', { key, progress_summary: 'Half way' });
      await call(url, 'deliver', { key, summary: 'Finished on v2.2' });
      const verified = await call(url, 'check_key', { key, mark_verified: true });
      assert.equal(verified.status, 'VERIFIED');
      assert.equal(verified.receipt.key, key);
    } finally {
      await srv.close();
    }
  },

  async 'a damaged state file is kept aside, never overwritten'() {
    const stateFile = path.join(tmpRoot, 'corrupt', 'state.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, '{"missions": [tru');
    const originalError = console.error;
    console.error = () => {};
    let srv;
    try {
      srv = await startBridgeServer({ port: 0, stateFile, workspacesRoot, publicDir });
    } finally {
      console.error = originalError;
    }
    await srv.close();
    const kept = fs.readdirSync(path.dirname(stateFile)).find((f) => f.startsWith('state.json.corrupt-'));
    assert.equal(fs.readFileSync(path.join(path.dirname(stateFile), kept), 'utf8'), '{"missions": [tru');
  },

  async 'GET /health, GET /metrics and the landing page'() {
    const options = { stateFile: path.join(tmpRoot, 'web', 'state.json'), workspacesRoot, publicDir };
    let srv = await startBridgeServer({ port: 0, ...options });
    const url = () => `http://localhost:${srv.port}`;
    const get = (route, accept = '*/*') => fetch(`${url()}${route}`, { headers: { Accept: accept } });
    try {
      const health = await (await get('/health')).json();
      assert.equal(health.status, 'ok');
      assert.equal(health.version, '2.2.0');

      const { key } = await call(url(), 'create_key', { mission: 'secret mission text' });
      await call(url(), 'create_key', { mission: 'another' });
      await call(url(), 'open_key', { key });
      await call(url(), 'write_file', { key, path: 'a.txt', content: 'a' });
      await call(url(), 'read_file', { key, path: 'a.txt' });
      await call(url(), 'read_file', { key, path: 'a.txt' });
      await callFails(url(), 'read_file', { key, path: 'missing.txt' }, /File not found/);
      await call(url(), 'checkpoint_key', { key, progress_summary: 'x' });

      const expected = { keysCreated: 2, keysDelivered: 0, keysVerified: 0, filesReadCount: 2, handoffCount: 1 };
      const res = await get('/metrics');
      assert.match(res.headers.get('content-type'), /application\/json/);
      const metrics = await res.json();
      assert.deepEqual({ ...metrics, ...expected }, metrics);
      assert.deepEqual(metrics.keysByStatus, { CREATED: 1, CLAIMED: 0, CHECKPOINTED: 1, DELIVERED: 0, VERIFIED: 0 });
      assert.doesNotMatch(JSON.stringify(metrics), /sb_|secret mission/, 'public metrics must not leak keys or missions');

      await srv.close();
      srv = await startBridgeServer({ port: 0, ...options });
      const afterRestart = await (await get('/metrics')).json();
      assert.deepEqual({ ...afterRestart, ...expected }, afterRestart, 'telemetry must survive a restart');

      const html = 'text/html,application/xhtml+xml';
      const fallback = await get('/', html);
      assert.match(fallback.headers.get('content-type'), /application\/json/);
      assert.equal((await fallback.json()).name, 'Sibidi by Coris Labs');
      fs.mkdirSync(publicDir, { recursive: true });
      fs.writeFileSync(path.join(publicDir, 'index.html'), '<h1>Sibidi</h1>');
      const page = await get('/', html);
      assert.match(page.headers.get('content-type'), /text\/html/);
      assert.equal(await page.text(), '<h1>Sibidi</h1>');
      assert.match((await get('/')).headers.get('content-type'), /application\/json/);
      assert.equal((await get('/nope')).status, 404);
    } finally {
      await srv.close();
    }
  },

  async 'MCP protocol: initialize, tools, batches, unknown calls'() {
    const srv = await startBridgeServer({
      port: 0,
      stateFile: path.join(tmpRoot, 'proto', 'state.json'),
      workspacesRoot,
      publicDir
    });
    const url = `http://localhost:${srv.port}`;
    const post = (body) => fetch(`${url}/mcp`, { method: 'POST', body: JSON.stringify(body) });
    try {
      const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      assert.ok(init.headers.get('mcp-session-id'));
      assert.deepEqual((await init.json()).result.serverInfo, { name: 'Sibidi', version: '2.2.0' });
      assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);

      const { tools } = await rpc(url, 'tools/list', {});
      assert.ok(tools.some((t) => t.name === 'checkpoint_key'));
      await callFails(url, 'no_such_tool', {}, /Unknown tool/);
      await callFails(url, 'open_key', { key: 'sb_unknown' }, /not found or expired/);
      await callFails(url, 'open_key', null, /not found or expired/);

      const ping = (id) => ({ jsonrpc: '2.0', id, method: 'ping' });
      assert.deepEqual((await (await post([ping(1), ping(2)])).json()).map((r) => r.id), [1, 2]);
      assert.equal((await post([])).status, 400);
      assert.equal((await post(Array.from({ length: 101 }, (_, i) => ping(i)))).status, 400);
      assert.equal((await (await post([null, 5])).json()).every((r) => r.error.code === -32600), true);

      // The MCP specification asks for 405 here. Official clients reconnect every second after any other answer.
      for (const target of ['/mcp', '/']) {
        const stream = await fetch(`${url}${target}`, { headers: { Accept: 'text/event-stream' } });
        assert.deepEqual([stream.status, stream.headers.get('allow')], [405, 'POST, DELETE']);
      }
    } finally {
      await srv.close();
    }
  },

  async 'security: traversal, link escape, oversized bodies, invalid JSON, crash attempts'() {
    const stateFile = path.join(tmpRoot, 'sec', 'state.json');
    const srv = await startBridgeServer({ port: 0, stateFile, workspacesRoot, publicDir });
    const url = `http://localhost:${srv.port}`;
    try {
      const { key } = await call(url, 'create_key', { mission: 'x' });
      await call(url, 'open_key', { key });
      await call(url, 'write_file', { key, path: 'ok/file.txt', content: 'fine' });

      const outside = path.join(tmpRoot, 'outside');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'top secret');
      for (const target of ['../../evil.txt', '..\\..\\evil.txt', path.join(outside, 'secret.txt'), 'ok/../../evil.txt']) {
        // Backslashes are ordinary file name characters outside Windows.
        if (target.includes('\\') && process.platform !== 'win32') continue;
        await callFails(url, 'read_file', { key, path: target }, /Access denied/);
        await callFails(url, 'write_file', { key, path: target, content: 'x' }, /Access denied/);
        await callFails(url, 'delete_file', { key, path: target }, /Access denied/);
        await callFails(url, 'list_files', { key, path: target }, /Access denied/);
      }
      assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'top secret');

      const { localDir } = JSON.parse(fs.readFileSync(stateFile, 'utf8')).missions[0];
      fs.symlinkSync(outside, path.join(localDir, 'link'), 'junction');
      fs.symlinkSync(path.join(outside, 'ghost'), path.join(localDir, 'dangling'), 'junction');
      for (const target of ['link/secret.txt', 'link/new.txt', 'link/deep/new.txt', 'dangling', 'dangling/new.txt']) {
        await callFails(url, 'write_file', { key, path: target, content: 'escaped' }, /Access denied/);
        await callFails(url, 'read_file', { key, path: target }, /Access denied/);
      }
      assert.deepEqual(fs.readdirSync(outside), ['secret.txt']);

      await callFails(url, 'read_file', { key, path: 'a\0b' }, /not a valid path/);
      await callFails(url, 'read_file', { key }, /"path" is required/);
      await callFails(url, 'write_file', { key, path: 'ok/file.txt' }, /"content" is required/);
      assert.equal((await call(url, 'read_file', { key, path: 'ok/file.txt' })).content, 'fine');
      await callFails(url, 'write_file', { key, path: 'big', content: 'a'.repeat(2 * 1024 * 1024 + 1) }, /too large/);
      const hostErrors = await rpc(url, 'tools/call', { name: 'list_files', arguments: { key, path: 'ok/file.txt' } });
      assert.equal(hostErrors.isError, true);
      assert.ok(!hostErrors.content[0].text.includes(path.basename(tmpRoot)), 'errors must not reveal host paths');

      const post = (route, body, headers = {}) => fetch(`${url}${route}`, { method: 'POST', body, headers });
      for (const body of ['{nope', '', '"\\u12"']) {
        const res = await post('/mcp', body);
        assert.equal(res.status, 400);
        assert.equal((await res.json()).error.code, -32700);
      }
      assert.equal((await (await post('/mcp', 'null')).json()).error.code, -32600);

      const oversized = await post('/mcp', 'a'.repeat(9 * 1024 * 1024));
      assert.equal(oversized.status, 413);
      assert.match((await oversized.json()).error.message, /too large/);
      const chunked = new ReadableStream({
        start(controller) {
          for (let i = 0; i < 10; i++) controller.enqueue(new Uint8Array(1024 * 1024));
          controller.close();
        }
      });
      const streamed = await fetch(`${url}/mcp`, { method: 'POST', body: chunked, duplex: 'half' });
      assert.equal(streamed.status, 413, 'the limit must also hold without a Content-Length');

      // Each of these used to kill the whole process.
      const upgrade =
        'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n';
      assert.match(await rawRequest(srv.port, 'GET // HTTP/1.1\r\nHost: x\r\n\r\n'), /400/);
      assert.match(await rawRequest(srv.port, 'GET /health HTTP/1.1\r\nHost: [\r\n\r\n'), /200/);
      assert.match(await rawRequest(srv.port, `GET // HTTP/1.1\r\nHost: x\r\n${upgrade}\r\n`), /400/);
      const handshake = `GET /ws/host HTTP/1.1\r\nHost: x\r\n${upgrade}`;
      assert.match(await rawRequest(srv.port, `${handshake}\r\n`, { resetOnReply: true }), /101/);

      // A socket that never registered cannot make the server buffer a large message.
      const flood = net.connect(srv.port, '127.0.0.1', () => flood.write(`${handshake}\r\n`));
      flood.on('error', () => {});
      const cut = new Promise((done) => flood.once('close', () => done('closed')));
      flood.once('data', () => {
        const header = Buffer.from([0x81, 0xff, 0, 0, 0, 0, 0, 0xf0, 0, 0, 0, 0, 0, 0]);
        flood.write(Buffer.concat([header, Buffer.alloc(200 * 1024)]));
      });
      assert.equal(await Promise.race([cut, new Promise((r) => setTimeout(r, 3000, 'still open'))]), 'closed');

      // A web page must not be able to drive a server running on the visitor's own machine.
      const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
      assert.equal((await post('/mcp', ping, { Origin: 'https://evil.example' })).status, 403);
      assert.equal((await post('/mcp', ping, { Origin: 'http://localhost:3000' })).status, 200);
      const local = handshake.replace('Host: x', `Host: localhost:${srv.port}`);
      assert.match(await rawRequest(srv.port, `${local}Origin: https://evil.example\r\n\r\n`), /403/);

      assert.equal((await fetch(`${url}/health`)).status, 200, 'the server must survive all of the above');
    } finally {
      await srv.close();
    }
  },

  async 'security: links cannot escape a folder connected from a PC or VPS'() {
    const dir = makeProject('linked-repo', { 'src/app.js': 'app' });
    const outside = makeProject('linked-outside', { 'secret.txt': 'top secret' });
    fs.symlinkSync(outside, path.join(dir, 'out'), 'junction');
    fs.symlinkSync(path.join(outside, 'ghost'), path.join(dir, 'dangling'), 'junction');
    fs.symlinkSync(path.join(dir, 'src'), path.join(dir, 'inner'), 'junction');
    const srv = await startBridgeServer({
      port: 0,
      stateFile: path.join(tmpRoot, 'linked', 'state.json'),
      workspacesRoot,
      publicDir
    });
    const url = `http://localhost:${srv.port}`;
    const conn = await connectWorkspace({ hubUrl: url, dir, name: 'linked', autoReconnect: false });
    try {
      const { key, workspace } = await call(url, 'create_key', { mission: 'x' });
      assert.equal(workspace, 'linked');
      for (const target of ['out/secret.txt', 'out/new.txt', 'out/deep/new.txt', 'dangling', 'dangling/new.txt']) {
        await callFails(url, 'write_file', { key, path: target, content: 'escaped' }, /Access denied/);
        await callFails(url, 'read_file', { key, path: target }, /Access denied/);
        await callFails(url, 'delete_file', { key, path: target }, /Access denied/);
      }
      assert.deepEqual(fs.readdirSync(outside), ['secret.txt']);
      assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'top secret');

      // Ordinary work is unaffected, including new nested folders and links that stay inside the project.
      await call(url, 'write_file', { key, path: 'new/deep/file.js', content: 'new' });
      await call(url, 'write_file', { key, path: 'inner/added.js', content: 'added' });
      assert.equal(fs.readFileSync(path.join(dir, 'src', 'added.js'), 'utf8'), 'added');
      assert.equal((await call(url, 'read_file', { key, path: 'inner/app.js' })).content, 'app');
    } finally {
      conn.close();
      await srv.close();
    }
  },

  async 'branding: English everywhere, version in sync'() {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
    assert.equal(pkg.name, 'sibidi-mcp');
    assert.equal(pkg.version, VERSION);
    assert.deepEqual(pkg.bin, { sibidi: './src/cli.js', agentbridge: './src/cli.js' });
    assert.equal(pkg.dependencies, undefined);
    assert.doesNotMatch(JSON.stringify(MCP_TOOLS), /[àâçéèêëîïôùûü]|AgentBridge|ivoire|paywall|premium|paid/i);

    // Whatever fs-ops, connector and ws can raise must be in English.
    const french = /[àâçéèêîôùû]|invalide|inconnue/;
    let checkedMessages = 0;
    for (const file of ['fs-ops.js', 'connector.js', 'ws.js']) {
      const source = fs.readFileSync(path.join(projectRoot, 'src', file), 'utf8');
      for (const [, , message] of source.matchAll(/new Error\((?:msg\.error \|\| )?(['`])(.*?)\1/g)) {
        assert.doesNotMatch(toEnglishError(message), french, `error not in English in ${file}: ${message}`);
        checkedMessages += 1;
      }
    }
    assert.ok(checkedMessages >= 12, `expected to find the error messages, found ${checkedMessages}`);
  },

  async 'a mistyped BRIDGE_USERS stops the server instead of opening it to everyone'() {
    const dir = path.join(tmpRoot, 'mistyped');
    const options = { port: 0, stateFile: path.join(dir, 'state.json'), workspacesRoot: path.join(dir, 'ws'), publicDir };
    const start = async (extra) => startBridgeServer({ ...options, inviteCode: '', ...extra });
    for (const bad of ['alice', 'alice:', ':s3cret', 'alice:s3cret,bob', 'alice:s3cret,:', ',', 'alice:s3cret,bob:s3cret', true]) {
      for (const inviteCode of ['', 'code']) {
        await assert.rejects(start({ usersRaw: bad, inviteCode }), (err) => {
          assert.match(err.message, /BRIDGE_USERS/);
          assert.doesNotMatch(err.message, /s3cret|alice|bob/, 'the message must not reveal what was typed');
          return true;
        });
      }
    }
    assert.equal(fs.existsSync(dir), false, 'a refused start must leave nothing behind');

    for (const [usersRaw, mode] of [['', 'open'], ['  ', 'open'], ['alice:s3cret', 'users'], [' alice : s3cret , bob:x:y, ', 'users']]) {
      const srv = await start({ usersRaw });
      await srv.close();
      assert.equal(srv.authMode, mode, `BRIDGE_USERS=${JSON.stringify(usersRaw)}`);
    }

    const cli = spawn(process.execPath, [path.join(projectRoot, 'src', 'cli.js'), 'server', '--port', '0'], {
      cwd: tmpRoot,
      env: { ...process.env, WORKSPACES_DIR: workspacesRoot, BRIDGE_USERS: 's3cret-without-a-name', BRIDGE_INVITE_CODE: '' }
    });
    let output = '';
    cli.stdout.on('data', (d) => (output += d));
    cli.stderr.on('data', (d) => (output += d));
    const timer = setTimeout(() => cli.kill(), 10_000);
    const code = await new Promise((done) => cli.once('close', done));
    clearTimeout(timer);
    assert.equal(code, 1, output);
    assert.match(output, /\[Sibidi\] Error: BRIDGE_USERS/);
    assert.doesNotMatch(output, /s3cret|Listening/);
  },

  async 'CLI: a mistyped command stops with an explanation instead of starting an open server'() {
    const missing = path.join(tmpRoot, 'no-such-folder');
    const cases = [
      [['server', '--user', 'me:s3cret'], /Unknown option for "sibidi server": --user\./],
      [['server', '--port'], /--port needs a value/],
      [['server', '--port', '87870'], /number from 0 to 65535/],
      [['server', '--invite'], /--invite needs a value/],
      [['server', '--invite='], /--invite needs a value/],
      [['server', '--users', '--port', '0'], /--users needs a value/],
      [['server', '8787'], /Unexpected argument: 8787/],
      [['serve'], /Unknown command: serve/],
      [['constructor'], /Unknown command: constructor/],
      [['connect', missing, '--hub', 'http://localhost:9'], /Folder not found/],
      [['connect', tmpRoot, '--hub', 'http://localhost:9'], /ECONNREFUSED/],
      [['connect', tmpRoot, 'extra'], /Unexpected argument: extra/],
      [['connect', tmpRoot, '--no-reconnect=false'], /--no-reconnect takes no value/],
      [['mcp-stdio', '--name', 'x'], /Unknown option for "sibidi mcp-stdio": --name/]
    ];
    const runOnce = (args) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(projectRoot, 'src', 'cli.js'), ...args], {
          cwd: tmpRoot,
          env: { ...process.env, PORT: '0', BRIDGE_USERS: '', BRIDGE_INVITE_CODE: '', WORKSPACES_DIR: workspacesRoot }
        });
        const timer = setTimeout(() => child.kill(), 20_000);
        let output = '';
        child.stdout.on('data', (d) => (output += d));
        child.stderr.on('data', (d) => (output += d));
        child.once('close', (code) => {
          clearTimeout(timer);
          resolve({ code, output });
        });
      });
    const results = await Promise.all(cases.map(([args]) => runOnce(args)));
    results.forEach(({ code, output }, i) => {
      const [args, message] = cases[i];
      assert.equal(code, 1, `${args.join(' ')}: ${output}`);
      assert.match(output, message);
      assert.doesNotMatch(output, /Listening|s3cret/);
    });
    for (const args of [['help'], ['--help'], ['-h'], ['server', '--help']]) {
      const { code, output } = await runOnce(args);
      assert.equal(code, 0);
      assert.match(output, /Usage:[^]*sibidi server[^]*sibidi worker/);
    }
  },

  async 'an invite code works even when it was saved with spaces around it'() {
    const dir = path.join(tmpRoot, 'invite-spaces');
    const srv = await startBridgeServer({
      port: 0,
      usersRaw: '',
      inviteCode: ' the-code ',
      stateFile: path.join(dir, 'state.json'),
      workspacesRoot: path.join(dir, 'ws')
    });
    try {
      assert.equal(srv.authMode, 'invite');
      for (const [code, accepted] of [['the-code', true], ['another', false]]) {
        const conn = connectWorkspace({
          hubUrl: `http://localhost:${srv.port}`,
          dir: workspacesRoot,
          name: 'p',
          token: code,
          autoReconnect: false
        });
        if (accepted) (await conn).close();
        else await assert.rejects(conn, /Invalid token/);
      }
    } finally {
      await srv.close();
    }
  },

  async 'CLI: server and mcp-stdio commands'() {
    const cli = path.join(projectRoot, 'src', 'cli.js');
    const children = [];
    const run = (args) => {
      const child = spawn(process.execPath, [cli, ...args], {
        cwd: tmpRoot,
        env: { ...process.env, WORKSPACES_DIR: workspacesRoot, BRIDGE_USERS: '', BRIDGE_INVITE_CODE: '' }
      });
      child.output = '';
      child.stdout.on('data', (d) => (child.output += d));
      children.push(child);
      return child;
    };
    try {
      const server = run(['server', '--port', '0', '--state-file', path.join(tmpRoot, 'cli', 'state.json')]);
      await waitFor(() => /Open mode/.test(server.output), 'CLI server must start', 10_000);
      assert.match(server.output, /^\[Sibidi\] Listening on http:\/\/localhost:\d+\/mcp \(mode: open/);
      const hub = server.output.match(/http:\/\/localhost:\d+/)[0];

      const stdio = run(['mcp-stdio', '--hub', hub]);
      stdio.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'initialize' })}\n`);
      await waitFor(() => stdio.output.includes('\n'), 'stdio bridge must answer', 10_000);
      assert.equal(JSON.parse(stdio.output).result.serverInfo.name, 'Sibidi');

      stdio.output = '';
      stdio.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'ping', pad: 'a'.repeat(9 * 1024 * 1024) })}\n`);
      await waitFor(() => stdio.output.includes('\n'), 'stdio bridge must report HTTP errors', 10_000);
      const failure = JSON.parse(stdio.output);
      assert.equal(failure.id, 8);
      assert.match(failure.error.message, /413/);

      // Every request of a batch gets its answer, with the real reason, even when the server cannot be reached.
      const offline = run(['mcp-stdio', '--hub=http://localhost:59999']);
      const batch = [{ id: 1, method: 'ping' }, { method: 'notifications/initialized' }, { id: 2, method: 'ping' }];
      offline.stdin.write(`${JSON.stringify(batch.map((m) => ({ jsonrpc: '2.0', ...m })))}\n`);
      await waitFor(() => offline.output.trim().split('\n').length === 2, 'both requests must be answered', 10_000);
      const answers = offline.output.trim().split('\n').map((line) => JSON.parse(line));
      assert.deepEqual(answers.map((a) => a.id), [1, 2]);
      assert.match(answers[0].error.message, /ECONNREFUSED/);
    } finally {
      await Promise.all(
        children.map(
          (child) =>
            new Promise((done) => {
              if (child.exitCode !== null) return done();
              child.once('exit', done);
              child.kill();
            })
        )
      );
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
    console.log(`✅ E2E: ${Object.keys(tests).length} tests passed`);
    process.exitCode = 0;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

run().catch((e) => {
  console.error('❌ E2E failed:', e);
  process.exit(1);
});
