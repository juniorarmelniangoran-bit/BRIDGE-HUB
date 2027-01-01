import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startBridgeServer } from '../src/server.js';
import { TrustAuthority, canonicalJson, computeTrustScore, hashDeliverable, normalizeAgentId } from '../src/trust.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sibidi-trust-'));
const workspacesRoot = path.join(tmpRoot, 'workspaces');
const usersRaw = 'junior:tok_junior,alex:tok_alex';
const owner = { token: 'tok_junior' };
const worker = { token: 'tok_alex' };

async function callRaw(url, name, args, { token = '' } = {}) {
  const res = await fetch(`${url}/mcp${token ? `?token=${token}` : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  });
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

async function verify(url, body) {
  const res = await fetch(`${url}/v1/trust/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
  return { status: res.status, ...(await res.json()) };
}

async function profile(url, agentId) {
  const res = await fetch(`${url}/v1/trust/${encodeURIComponent(agentId)}`);
  assert.equal(res.status, 200);
  return res.json();
}

/** What a third party would write from the documentation alone, sharing no code with src/trust.js. */
function verifyIndependently(receipt, publicKeyPem) {
  const { signature, ...claims } = receipt;
  const canonical = JSON.stringify(Object.fromEntries(Object.entries(claims).sort(([a], [b]) => (a < b ? -1 : 1))));
  return crypto.verify(null, Buffer.from(canonical), publicKeyPem, Buffer.from(signature, 'base64'));
}

async function deliverMission(url, agentName, { summary = 'Done', reads = 1, handoffs = 0 } = {}) {
  const { key } = await call(url, 'create_key', { mission: 'Private mission', deliverable: 'It works' }, owner);
  await call(url, 'open_key', { key, agent_name: agentName }, worker);
  await call(url, 'write_file', { key, path: 'out.txt', content: key }, worker);
  for (let i = 0; i < reads; i++) await call(url, 'read_file', { key, path: 'out.txt' });
  for (let i = 0; i < handoffs; i++) await call(url, 'checkpoint_key', { key, progress_summary: `step ${i}` });
  await call(url, 'deliver', { key, summary, agent_name: agentName }, worker);
  return key;
}

const tests = {
  async 'keypair: generated once, reloaded, or taken from the environment'() {
    const keyFile = path.join(tmpRoot, 'keys', 'trust-keypair.json');
    const first = new TrustAuthority({ keyFile });
    const stored = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
    assert.equal(stored.algorithm, 'Ed25519');
    assert.equal(stored.public_key_pem, first.publicKeyPem);
    if (process.platform !== 'win32') assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
    assert.equal(new TrustAuthority({ keyFile }).publicKeyPem, first.publicKeyPem);

    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const der = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
    const expected = publicKey.export({ type: 'spki', format: 'pem' });
    for (const value of [pem, pem.replace(/\n/g, '\\n'), der]) {
      assert.equal(new TrustAuthority({ keyFile, privateKey: value }).publicKeyPem, expected);
    }

    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const wrongType = rsa.export({ type: 'pkcs8', format: 'pem' });
    assert.throws(() => new TrustAuthority({ privateKey: wrongType }), /expected Ed25519/);
    assert.throws(() => new TrustAuthority({ privateKey: 'garbage' }), /Invalid trust private key/);

    fs.writeFileSync(keyFile, '{broken');
    assert.throws(() => new TrustAuthority({ keyFile }), /Cannot read the trust keypair/);
    assert.equal(fs.readFileSync(keyFile, 'utf8'), '{broken', 'a damaged keypair must never be replaced silently');
  },

  async 'score: deterministic, bounded, rewards volume and focused reads'() {
    const score = (verifiedCount, avgFilesRead) => computeTrustScore({ verifiedCount, avgFilesRead });
    assert.equal(score(0, 0), 0);
    assert.equal(score(10, 0), 500);
    assert.equal(score(10, 5), score(10, 5));
    assert.ok(score(1, 2) < score(10, 2) && score(10, 2) < score(100, 2));
    assert.ok(score(50, 2) > score(50, 200));
    for (const n of [1, 1e3, 1e9]) for (const avg of [0, 1e6]) assert.ok(score(n, avg) >= 0 && score(n, avg) <= 1000);

    assert.equal(normalizeAgentId('  Claude  Code '), 'claude-code');
    assert.equal(normalizeAgentId('claude-code'), 'claude-code');
    assert.equal(normalizeAgentId('///'), '');
    assert.equal(canonicalJson({ b: [1, { d: null, c: 'x' }], a: true }), '{"a":true,"b":[1,{"c":"x","d":null}]}');
  },

  async 'mark_verified issues a signed receipt, tampering is detected'() {
    const srv = await startBridgeServer({
      port: 0,
      usersRaw,
      stateFile: path.join(tmpRoot, 'sign', 'state.json'),
      workspacesRoot
    });
    const url = `http://localhost:${srv.port}`;
    try {
      const key = await deliverMission(url, 'Claude Code', { reads: 3, handoffs: 2 });

      // The worker holds the key but not the owner's token: it cannot certify its own work.
      await callFails(url, 'check_key', { key, mark_verified: true }, /only the owner/);
      await callFails(url, 'check_key', { key, mark_verified: true }, /only the owner/, { token: 'tok_alex' });
      await callFails(url, 'check_key', { key, mark_verified: 'true' }, /must be true or false/, owner);
      assert.equal((await call(url, 'check_key', { key, mark_verified: false }, owner)).status, 'DELIVERED');
      assert.equal((await profile(url, 'claude-code')).verified_count, 0);

      const verified = await call(url, 'check_key', { key, mark_verified: true }, owner);
      const { receipt } = verified;
      assert.equal(verified.status, 'VERIFIED');
      assert.deepEqual(Object.keys(receipt).sort(), [
        'agent_id',
        'deliverable_hash',
        'filesReadCount',
        'handoffCount',
        'is_self_verified',
        'issuer_user',
        'key',
        'signature',
        'verified_at',
        'worker_user'
      ]);
      assert.equal(receipt.key, key);
      assert.equal(receipt.agent_id, 'claude-code');
      assert.equal(receipt.filesReadCount, 3);
      assert.equal(receipt.handoffCount, 2);
      assert.equal(receipt.deliverable_hash, hashDeliverable(verified), 'the owner can recompute the hash');

      const again = await call(url, 'check_key', { key, mark_verified: true }, owner);
      assert.deepEqual(again.receipt, receipt, 'verifying twice must not issue a second receipt');

      const { public_key_pem: publicKeyPem } = await profile(url, 'Claude Code');
      assert.equal(verifyIndependently(receipt, publicKeyPem), true);
      assert.deepEqual(await verify(url, { receipt }), { status: 200, valid: true });
      const reordered = Object.fromEntries(Object.entries(receipt).reverse());
      assert.equal((await verify(url, { receipt: reordered })).valid, true, 'field order is irrelevant');

      const flipped = Buffer.from(receipt.signature, 'base64');
      flipped[0] ^= 1;
      const { signature, ...claims } = receipt;
      const otherKey = crypto.generateKeyPairSync('ed25519').privateKey;
      const forged = crypto.sign(null, Buffer.from(canonicalJson(claims)), otherKey).toString('base64');
      const tampered = {
        key: { key: 'sb_other' },
        agent_id: { agent_id: 'impostor' },
        verified_at: { verified_at: '2020-01-01T00:00:00.000Z' },
        filesReadCount: { filesReadCount: 1 },
        'filesReadCount type': { filesReadCount: '3' },
        handoffCount: { handoffCount: 0 },
        deliverable_hash: { deliverable_hash: 'f'.repeat(64) },
        'extra unsigned field': { trust_score: 1000 },
        'missing field': { agent_id: undefined },
        'flipped signature bit': { signature: flipped.toString('base64') },
        'junk in signature': { signature: `${signature}!!` },
        'empty signature': { signature: '' },
        'signature from another key': { signature: forged }
      };
      for (const [what, change] of Object.entries(tampered)) {
        const result = await verify(url, { receipt: { ...receipt, ...change } });
        assert.deepEqual(result, { status: 200, valid: false }, `tampered receipt accepted: ${what}`);
      }
      for (const body of [{}, { receipt: null }, { receipt: 'x' }, [], 'null', '{nope', '']) {
        const result = await verify(url, body);
        assert.equal(result.status, 400);
        assert.equal(result.valid, false);
      }
      assert.equal((await verify(url, { receipt: [] })).valid, false);
      const nested = JSON.stringify({ receipt }).replace(/}}$/, `,"x":${'['.repeat(30_000)}${']'.repeat(30_000)}}}`);
      assert.deepEqual(await verify(url, nested), { status: 200, valid: false }, 'deep nesting must not cause a 500');
      assert.equal((await verify(url, { receipt, pad: 'a'.repeat(70_000) })).status, 413);
    } finally {
      await srv.close();
    }
  },

  async 'a verified key is sealed: publishing it in a receipt exposes nothing'() {
    const srv = await startBridgeServer({
      port: 0,
      usersRaw,
      stateFile: path.join(tmpRoot, 'seal', 'state.json'),
      workspacesRoot
    });
    const url = `http://localhost:${srv.port}`;
    try {
      const original = await deliverMission(url, 'Cursor');
      await call(url, 'check_key', { key: original, mark_verified: true }, owner);
      const [{ key }] = (await profile(url, 'cursor')).receipts;
      assert.equal(key, original);

      const sealed = /permanently sealed/;
      await callFails(url, 'open_key', { key }, sealed);
      await callFails(url, 'list_files', { key }, sealed);
      await callFails(url, 'read_file', { key, path: 'out.txt' }, sealed);
      await callFails(url, 'search_files', { key, query: 'sb_' }, sealed);
      await callFails(url, 'write_file', { key, path: 'out.txt', content: 'x' }, sealed);
      await callFails(url, 'delete_file', { key, path: 'out.txt' }, sealed);
      await callFails(url, 'checkpoint_key', { key, progress_summary: 'x' }, sealed);
      await callFails(url, 'deliver', { key, summary: 'x' }, sealed);

      for (const opts of [{}, { token: 'tok_alex' }]) {
        const outsider = await call(url, 'check_key', { key }, opts);
        assert.equal(outsider.status, 'VERIFIED');
        assert.doesNotMatch(JSON.stringify(outsider), /Private mission|out\.txt|It works/);
      }
      assert.equal((await call(url, 'check_key', { key }, owner)).mission, 'Private mission');
    } finally {
      await srv.close();
    }
  },

  async 'GET /v1/trust/:agent_id: aggregation, restart, key rotation, tampered ledger'() {
    const options = { usersRaw, stateFile: path.join(tmpRoot, 'ledger', 'state.json'), workspacesRoot };
    let srv = await startBridgeServer({ port: 0, ...options });
    const url = () => `http://localhost:${srv.port}`;
    const restart = async (extra = {}) => {
      await srv.close();
      const originalError = console.error;
      console.error = () => {};
      try {
        srv = await startBridgeServer({ port: 0, ...options, ...extra });
      } finally {
        console.error = originalError;
      }
    };
    try {
      const unknown = await profile(url(), 'nobody');
      assert.deepEqual({ ...unknown, public_key_pem: null }, {
        agent_id: 'nobody',
        trust_score: 0,
        verified_count: 0,
        third_party_verified_count: 0,
        self_verified_count: 0,
        unattributed_verified_count: 0,
        avg_files_read: 0,
        handoff_count: 0,
        public_key_pem: null,
        receipts: []
      });
      assert.equal((await fetch(`${url()}/v1/trust/%E0%A4%A`)).status, 400);
      assert.equal((await fetch(`${url()}/v1/trust/%2F`)).status, 400);

      const verifyNext = async (agent, opts) => {
        const key = await deliverMission(url(), agent, opts);
        return (await call(url(), 'check_key', { key, mark_verified: true }, owner)).receipt;
      };
      await verifyNext('Gemini', { reads: 1, handoffs: 1 });
      const newest = await verifyNext('gemini', { reads: 4, handoffs: 2 });
      await verifyNext('Codex');

      const before = await profile(url(), 'Gemini');
      assert.equal(before.verified_count, 2);
      assert.equal(before.avg_files_read, 2.5);
      assert.equal(before.handoff_count, 3);
      assert.equal(before.trust_score, computeTrustScore({ verifiedCount: 2, avgFilesRead: 2.5 }));
      assert.deepEqual(before.receipts[0], newest, 'newest receipt first');
      assert.ok(before.receipts.every((r) => verifyIndependently(r, before.public_key_pem)));
      assert.equal((await profile(url(), 'codex')).verified_count, 1);

      await restart();
      assert.deepEqual(await profile(url(), 'gemini'), before, 'the ledger and keypair must survive a restart');
      assert.equal((await verify(url(), { receipt: newest })).valid, true);

      // Receipts signed by a retired key can no longer be proven, so they stop counting.
      const nextKey = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
      await restart({ trustPrivateKey: nextKey });
      assert.equal((await profile(url(), 'gemini')).verified_count, 0);
      assert.equal((await verify(url(), { receipt: newest })).valid, false);

      // Editing the ledger on disk cannot raise a score, and expiry of the key keeps the proof.
      await srv.close();
      const state = JSON.parse(fs.readFileSync(options.stateFile, 'utf8'));
      assert.equal(state.receipts.length, 3, 'unproven receipts must stay on disk');
      state.receipts.find((r) => r.agent_id === 'codex').agent_id = 'gemini';
      state.missions.forEach((m) => (m.expiresAt = Date.now() - 1));
      fs.writeFileSync(options.stateFile, JSON.stringify(state));
      await restart();
      assert.deepEqual(await profile(url(), 'gemini'), before);
      assert.equal((await profile(url(), 'codex')).verified_count, 0);
    } finally {
      await srv.close();
    }
  },

  async 'stress: 20 concurrent keys through the full lifecycle'() {
    const options = { usersRaw, stateFile: path.join(tmpRoot, 'stress', 'state.json'), workspacesRoot };
    const srv = await startBridgeServer({ port: 0, ...options });
    const url = `http://localhost:${srv.port}`;
    const N = 20;
    try {
      const receipts = await Promise.all(
        Array.from({ length: N }, async (_, i) => {
          const { key } = await call(url, 'create_key', { mission: `Job ${i}`, target_files: ['result.txt'] }, owner);
          const agent = `Worker ${i % 4}`;
          await call(url, 'open_key', { key, agent_name: agent });
          await call(url, 'write_file', { key, path: 'result.txt', content: `job-${i}` });
          await call(url, 'checkpoint_key', { key, progress_summary: `half ${i}`, modified_files: ['result.txt'] });
          const resumed = await call(url, 'open_key', { key, agent_name: agent });
          assert.equal(resumed.checkpoint.progress_summary, `half ${i}`);
          assert.equal((await call(url, 'read_file', { key, path: 'result.txt' })).content, `job-${i}`);
          await call(url, 'deliver', { key, summary: `finished ${i}` });
          const done = await call(url, 'check_key', { key, mark_verified: true }, owner);
          assert.equal(done.mission, `Job ${i}`);
          assert.equal(done.deliverySummary, `finished ${i}`);
          return done.receipt;
        })
      );

      assert.equal(new Set(receipts.map((r) => r.key)).size, N, 'keys must be unique');
      const checks = await Promise.all(receipts.map((receipt) => verify(url, { receipt })));
      assert.ok(checks.every((c) => c.valid));

      const metrics = await (await fetch(`${url}/metrics`)).json();
      for (const field of ['keysCreated', 'keysDelivered', 'keysVerified', 'filesReadCount', 'handoffCount', 'receiptsIssued']) {
        assert.equal(metrics[field], N, field);
      }
      assert.equal(metrics.keysByStatus.VERIFIED, N);
      for (let w = 0; w < 4; w++) assert.equal((await profile(url, `worker-${w}`)).verified_count, N / 4);

      const onDisk = JSON.parse(fs.readFileSync(options.stateFile, 'utf8'));
      assert.equal(onDisk.missions.length, N);
      assert.equal(onDisk.receipts.length, N);
    } finally {
      await srv.close();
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
    console.log(`✅ Trust: ${Object.keys(tests).length} tests passed`);
    process.exitCode = 0;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

run().catch((e) => {
  console.error('❌ Trust failed:', e);
  process.exit(1);
});
