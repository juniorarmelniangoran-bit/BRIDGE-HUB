import fs from 'node:fs';
import path from 'node:path';

export const STATUS = Object.freeze({
  CREATED: 'CREATED',
  CLAIMED: 'CLAIMED',
  CHECKPOINTED: 'CHECKPOINTED',
  DELIVERED: 'DELIVERED',
  VERIFIED: 'VERIFIED'
});

// Statuses written before version 2.2 (ab_... keys).
const LEGACY_STATUS = {
  pending: STATUS.CREATED,
  in_progress: STATUS.CLAIMED,
  delivered: STATUS.DELIVERED
};

const EMPTY_TELEMETRY = {
  keysCreated: 0,
  keysDelivered: 0,
  keysVerified: 0,
  filesReadCount: 0,
  handoffCount: 0,
  rateLimitedCount: 0
};

/** Fills the fields a mission saved by an older version does not have. */
function upgradeMission(item) {
  return {
    targetFiles: [],
    deliverable: '',
    modelHint: null,
    verificationCmd: null,
    changedFiles: [],
    checkpoints: [],
    filesReadCount: 0,
    handoffCount: 0,
    workerUser: null,
    ...item,
    status: LEGACY_STATUS[item.status] || STATUS[item.status] || STATUS.CREATED
  };
}

export class PersistentMissionStore {
  constructor(stateFile) {
    this.stateFile = stateFile ? path.resolve(stateFile) : null;
    this.missions = new Map();
    this.receipts = [];
    // Keys that expired but whose shared folder may still be on disk: key -> expiry time.
    this.expiredSpaces = new Map();
    this.telemetry = { ...EMPTY_TELEMETRY };
    this.closed = false;
    if (this.stateFile) {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      this._load();
    }
    this._gcTimer = setInterval(() => {
      try {
        this.pruneExpired();
      } catch (err) {
        // A full disk or a locked file must not take the server down. The next change saves everything again.
        console.error(`[Sibidi] Could not save the state file (${err.code || err.message}).`);
      }
    }, 60_000);
    if (this._gcTimer.unref) this._gcTimer.unref();
  }

  _load() {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return;
    const raw = fs.readFileSync(this.stateFile, 'utf8');
    if (!raw.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Keep the damaged file: the next save() would otherwise erase keys and signed receipts for good.
      const backup = `${this.stateFile}.corrupt-${Date.now()}`;
      fs.renameSync(this.stateFile, backup);
      console.error(`[Sibidi] State file is not valid JSON. Starting empty; the original was kept at ${backup}`);
      return;
    }
    const now = Date.now();
    for (const item of Array.isArray(parsed?.missions) ? parsed.missions : []) {
      if (!item || !item.key) continue;
      if (item.expiresAt > now) this.missions.set(item.key, upgradeMission(item));
      else this._expire(item);
    }
    if (Array.isArray(parsed?.receipts)) this.receipts = parsed.receipts;
    for (const name of Object.keys(EMPTY_TELEMETRY)) {
      const value = parsed?.telemetry?.[name];
      if (Number.isSafeInteger(value) && value >= 0) this.telemetry[name] = value;
    }
  }

  save() {
    if (!this.stateFile) return;
    const payload = JSON.stringify(
      {
        version: 2,
        savedAt: Date.now(),
        telemetry: this.telemetry,
        missions: Array.from(this.missions.values()),
        receipts: this.receipts
      },
      null,
      2
    );
    const tmp = `${this.stateFile}.tmp.${process.pid}`;
    // Mission keys are bearer credentials, so the file is readable by its owner only.
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.stateFile);
  }

  set(key, record) {
    this.missions.set(key, record);
    this.save();
  }

  getValid(key) {
    if (!key) return null;
    const m = this.missions.get(String(key).trim());
    if (!m) return null;
    if (Date.now() > m.expiresAt) {
      this._expire(m);
      this.save();
      return null;
    }
    return m;
  }

  _expire(mission) {
    this.missions.delete(mission.key);
    if (mission.localDir) this.expiredSpaces.set(mission.key, mission.expiresAt);
  }

  /**
   * When the shared folder of a key stopped being reachable: at expiry, or once VERIFIED because sealed keys
   * refuse every file operation. Returns null for a key in use and undefined for a key this store never had.
   */
  retiredAt(key) {
    const m = this.missions.get(key);
    if (!m) return this.expiredSpaces.get(key);
    if (m.status === STATUS.VERIFIED) return m.verifiedAt ?? m.expiresAt;
    return Date.now() > m.expiresAt ? m.expiresAt : null;
  }

  /** Receipts outlive their mission: expiry removes the key, never the proof. */
  findReceipt(key) {
    return this.receipts.find((r) => r?.key === key) || null;
  }

  countByStatus() {
    const counts = Object.fromEntries(Object.keys(STATUS).map((s) => [s, 0]));
    for (const m of this.missions.values()) counts[m.status] += 1;
    return counts;
  }

  pruneExpired() {
    const now = Date.now();
    let changed = false;
    for (const m of this.missions.values()) {
      if (now > m.expiresAt) {
        this._expire(m);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  get size() {
    return this.missions.size;
  }

  close() {
    // A second close() must not write stale data over the file of a server started since.
    if (this.closed) return;
    this.closed = true;
    clearInterval(this._gcTimer);
    this.save();
  }
}
