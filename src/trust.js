import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RECEIPT_FIELDS = [
  'agent_id',
  'deliverable_hash',
  'filesReadCount',
  'handoffCount',
  'key',
  'signature',
  'verified_at'
];
// Added after the first v2.2 receipts, which stay valid without them. All three or none.
const IDENTITY_FIELDS = ['is_self_verified', 'issuer_user', 'worker_user'];
const FULL_RECEIPT_FIELDS = [...RECEIPT_FIELDS, ...IDENTITY_FIELDS].sort();
const MAX_AGENT_ID_LENGTH = 128;
const MAX_RAW_NAME_LENGTH = 1024;
const MAX_PUBLISHED_RECEIPTS = 100;

// A verification without a proven third party counts for a tenth of a mission, and all of them together for
// 2.5 missions at most. An agent with nothing else can therefore never score above 200.
const UNPROVEN_WEIGHT = 0.1;
const UNPROVEN_CAP = 2.5;

/** Deterministic JSON: object keys sorted recursively, no whitespace. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const body = Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
    return `{${body.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** "Claude Code", "claude code" and "claude-code" are the same agent. */
export function normalizeAgentId(name) {
  return String(name ?? '')
    // Trimming dashes takes quadratic time, and GET /v1/trust/:agent_id accepts a URL of several kilobytes.
    .slice(0, MAX_RAW_NAME_LENGTH)
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._@:-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_AGENT_ID_LENGTH);
}

/** SHA-256 over the deliverable contract, the delivery report and the files Sibidi saw change. */
export function hashDeliverable({ deliverable, deliverySummary, changedFiles }) {
  const payload = canonicalJson({
    changedFiles: changedFiles || [],
    deliverable: deliverable || '',
    deliverySummary: deliverySummary || ''
  });
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

function isCount(n) {
  return Number.isSafeInteger(n) && n >= 0;
}

function isUser(name) {
  return name === null || (typeof name === 'string' && name !== '');
}

/**
 * Exactly the known fields, with or without the three identity fields, all flat. The signature already covers any
 * extra field; checking the shape first keeps hostile input (thousands of nested arrays) away from the recursive
 * canonicalJson.
 */
export function isWellFormedReceipt(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
  const keys = Object.keys(r).sort();
  const hasIdentity = keys.length === FULL_RECEIPT_FIELDS.length;
  const expected = hasIdentity ? FULL_RECEIPT_FIELDS : RECEIPT_FIELDS;
  if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i])) return false;
  if (hasIdentity && !(isUser(r.issuer_user) && isUser(r.worker_user) && typeof r.is_self_verified === 'boolean')) {
    return false;
  }
  return (
    typeof r.key === 'string' &&
    r.key !== '' &&
    typeof r.agent_id === 'string' &&
    r.agent_id !== '' &&
    typeof r.verified_at === 'string' &&
    isCount(r.filesReadCount) &&
    isCount(r.handoffCount) &&
    typeof r.deliverable_hash === 'string' &&
    /^[0-9a-f]{64}$/.test(r.deliverable_hash) &&
    typeof r.signature === 'string'
  );
}

function parsePrivateKey(raw, source) {
  const text = String(raw).trim().replace(/\\n/g, '\n');
  let key;
  try {
    key = text.includes('-----BEGIN')
      ? crypto.createPrivateKey(text)
      : crypto.createPrivateKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    // The original error is dropped on purpose: it can echo key material.
    throw new Error(`Invalid trust private key in ${source}: expected an Ed25519 PKCS#8 key (PEM or base64 DER).`);
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Invalid trust private key in ${source}: expected Ed25519, got ${key.asymmetricKeyType}.`);
  }
  return key;
}

function readKeyFile(keyFile) {
  let pem;
  try {
    pem = JSON.parse(fs.readFileSync(keyFile, 'utf8')).private_key_pem;
  } catch (err) {
    throw new Error(`Cannot read the trust keypair in ${keyFile} (${err.code || 'invalid JSON'}).`);
  }
  return parsePrivateKey(pem ?? '', keyFile);
}

function loadOrCreateKey(keyFile) {
  if (!keyFile) return crypto.generateKeyPairSync('ed25519').privateKey;
  // An unreadable file throws instead of being replaced: a new key would silently void every issued receipt.
  if (fs.existsSync(keyFile)) return readKeyFile(keyFile);

  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const payload = {
    algorithm: 'Ed25519',
    created_at: new Date().toISOString(),
    public_key_pem: publicKey.export({ type: 'spki', format: 'pem' }),
    private_key_pem: privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  try {
    fs.writeFileSync(keyFile, `${JSON.stringify(payload, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code === 'EEXIST') return readKeyFile(keyFile);
    throw err;
  }
  return privateKey;
}

export class TrustAuthority {
  constructor({ keyFile = null, privateKey = '' } = {}) {
    this.privateKey = privateKey
      ? parsePrivateKey(privateKey, 'SIBIDI_TRUST_PRIVATE_KEY')
      : loadOrCreateKey(keyFile ? path.resolve(keyFile) : null);
    this.publicKey = crypto.createPublicKey(this.privateKey);
    this.publicKeyPem = this.publicKey.export({ type: 'spki', format: 'pem' });
  }

  /** issuerUser is the authenticated user who verifies, or null in open mode, where nobody is authenticated. */
  issueReceipt(mission, issuerUser = null, verifiedAt = Date.now()) {
    const workerUser = mission.workerUser ?? null;
    const claims = {
      key: mission.key,
      agent_id: normalizeAgentId(mission.workerAgent) || 'anonymous',
      verified_at: new Date(verifiedAt).toISOString(),
      filesReadCount: mission.filesReadCount,
      handoffCount: mission.handoffCount,
      deliverable_hash: hashDeliverable(mission),
      issuer_user: issuerUser,
      worker_user: workerUser,
      is_self_verified: issuerUser === null || issuerUser === workerUser
    };
    const signature = crypto.sign(null, Buffer.from(canonicalJson(claims), 'utf8'), this.privateKey);
    return { ...claims, signature: signature.toString('base64') };
  }

  verifyReceipt(receipt) {
    if (!isWellFormedReceipt(receipt)) return false;
    const { signature, ...claims } = receipt;
    const sig = Buffer.from(signature, 'base64');
    // Node's base64 decoder skips junk characters, so require the exact canonical encoding.
    if (sig.length !== 64 || sig.toString('base64') !== signature) return false;
    return crypto.verify(null, Buffer.from(canonicalJson(claims), 'utf8'), this.publicKey, sig);
  }
}

/**
 * True only when two different authenticated users are on the receipt. An unknown worker does not qualify:
 * otherwise an owner could do the work, leave out their token and pass for a third party.
 */
export function isThirdPartyVerified(receipt) {
  return Boolean(receipt.issuer_user && receipt.worker_user && receipt.issuer_user !== receipt.worker_user);
}

/** What the receipts are worth to the score: an effective mission count and the average reads under the same weights. */
export function weighReceipts(receipts) {
  const total = (list) => list.reduce((sum, r) => sum + r.filesReadCount, 0);
  const proven = receipts.filter(isThirdPartyVerified);
  const unproven = receipts.filter((r) => !isThirdPartyVerified(r));
  const unprovenCount = Math.min(unproven.length * UNPROVEN_WEIGHT, UNPROVEN_CAP);
  const verifiedCount = proven.length + unprovenCount;
  if (!verifiedCount) return { verifiedCount: 0, avgFilesRead: 0 };
  const unprovenReads = unproven.length ? (total(unproven) / unproven.length) * unprovenCount : 0;
  return { verifiedCount, avgFilesRead: (total(proven) + unprovenReads) / verifiedCount };
}

/**
 * Sibidi Trust Score (0-1000), a pure function of verified receipts, fed by weighReceipts().
 *  - confidence n / (n + 10): one verified mission proves little, many prove a lot
 *  - efficiency: up to 20% of the score rewards reading fewer files per mission (zero-rescan)
 * Handoffs are reported but never penalized: checkpointing before a usage limit is intended use.
 */
export function computeTrustScore({ verifiedCount, avgFilesRead }) {
  if (!verifiedCount) return 0;
  const confidence = verifiedCount / (verifiedCount + 10);
  const efficiency = 1 / (1 + avgFilesRead / 25);
  return Math.round(1000 * confidence * (0.8 + 0.2 * efficiency));
}

export function buildTrustProfile(agentId, allReceipts, publicKeyPem) {
  const receipts = allReceipts.filter((r) => r.agent_id === agentId);
  const verifiedCount = receipts.length;
  const sum = (field) => receipts.reduce((total, r) => total + r[field], 0);
  const avgFilesRead = verifiedCount ? sum('filesReadCount') / verifiedCount : 0;
  return {
    agent_id: agentId,
    trust_score: computeTrustScore(weighReceipts(receipts)),
    verified_count: verifiedCount,
    third_party_verified_count: receipts.filter(isThirdPartyVerified).length,
    self_verified_count: receipts.filter((r) => r.is_self_verified === true).length,
    // Worker not authenticated, or a receipt from before identities were recorded: weighted like a self-verification.
    unattributed_verified_count: receipts.filter((r) => !isThirdPartyVerified(r) && r.is_self_verified !== true).length,
    avg_files_read: Math.round(avgFilesRead * 100) / 100,
    handoff_count: sum('handoffCount'),
    public_key_pem: publicKeyPem,
    // Newest first, capped so one public request cannot pull an unbounded ledger.
    receipts: receipts.slice(-MAX_PUBLISHED_RECEIPTS).reverse()
  };
}
