import fs from 'node:fs';
import path from 'node:path';
import { WS_REPLACED, connectWebSocket } from './ws.js';
import { listDirFiles, readDirFile, writeDirFile, deleteDirFile, searchDirFiles } from './fs-ops.js';

export async function connectWorkspace({
  hubUrl,
  dir,
  name,
  token = '',
  inviteCode = '',
  autoReconnect = true,
  initialRetryMs = 2000,
  maxRetryMs = 30000,
  registerTimeoutMs = 15_000,
  onStatus = () => {}
}) {
  const absRoot = path.resolve(dir);
  if (!fs.statSync(absRoot, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Folder not found: ${dir}`);
  const wsName = name || path.basename(absRoot);
  const parsed = new URL(hubUrl);
  const proto = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${parsed.host}/ws/host`;

  let currentWs = null;
  let stopped = false;
  let retryTimer = null;
  let retryDelay = initialRetryMs;

  async function dialOnce() {
    const ws = await connectWebSocket(wsUrl);
    if (stopped) {
      ws.socket.destroy();
      throw new Error('The connector was closed.');
    }
    currentWs = ws;

    let registerTimer = null;
    const regInfo = await new Promise((resolve, reject) => {
      registerTimer = setTimeout(() => {
        reject(new Error('The server did not confirm the connection in time.'));
        ws.socket.destroy();
      }, registerTimeoutMs);
      const onMsg = (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (msg.type === 'registered') {
          ws.off('message', onMsg);
          resolve(msg);
        } else if (msg.type === 'register_error') {
          ws.off('message', onMsg);
          const err = new Error(msg.error || 'Registration refused.');
          err.fatalAuth = true;
          reject(err);
        }
      };
      ws.on('message', onMsg);
      ws.once('error', reject);
      ws.once('close', (code) => {
        const err = new Error(`Connection closed before registration (code ${code}).`);
        if (code === 1008) err.fatalAuth = true;
        reject(err);
      });
      ws.sendJSON({
        type: 'register_workspace',
        name: wsName,
        token: token || inviteCode || ''
      });
    }).finally(() => clearTimeout(registerTimer));

    retryDelay = initialRetryMs;
    onStatus('connected', regInfo);

    let awaitingPong = false;
    const hb = setInterval(() => {
      if (ws.readyState !== 1) return;
      if (awaitingPong) {
        ws.close(1001, 'heartbeat_timeout');
        return;
      }
      awaitingPong = true;
      ws.ping('hb');
    }, 20_000);
    if (hb.unref) hb.unref();

    ws.on('pong', () => {
      awaitingPong = false;
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.type !== 'rpc_request') return;
      try {
        let result;
        if (msg.method === 'list_files') result = { entries: listDirFiles(absRoot, msg.params?.path || '.') };
        else if (msg.method === 'read_file') result = readDirFile(absRoot, msg.params?.path);
        else if (msg.method === 'write_file') result = writeDirFile(absRoot, msg.params?.path, msg.params?.content);
        else if (msg.method === 'delete_file') result = deleteDirFile(absRoot, msg.params?.path);
        else if (msg.method === 'search_files') result = searchDirFiles(absRoot, msg.params?.query);
        else throw new Error(`Unknown method: ${msg.method}`);
        ws.sendJSON({ type: 'rpc_response', id: msg.id, result });
      } catch (err) {
        ws.sendJSON({ type: 'rpc_response', id: msg.id, error: err.message });
      }
    });

    ws.on('close', (code) => {
      clearInterval(hb);
      if (currentWs === ws) currentWs = null;
      if (stopped) return;
      if (code === 1008) {
        onStatus('auth_failed', { code });
        stopped = true;
        return;
      }
      if (code === WS_REPLACED) {
        // Reconnecting would only push the other one out in turn, and calls would alternate between two folders.
        stopped = true;
        onStatus('replaced', { name: wsName });
        return;
      }
      if (autoReconnect) {
        scheduleReconnect();
      }
    });

    ws.on('error', () => {});
    return regInfo;
  }

  function scheduleReconnect() {
    if (stopped || retryTimer) return;
    const delay = retryDelay;
    retryDelay = Math.min(maxRetryMs, Math.round(retryDelay * 1.8));
    onStatus('reconnecting', { delayMs: delay });
    retryTimer = setTimeout(async () => {
      retryTimer = null;
      if (stopped) return;
      try {
        await dialOnce();
      } catch (err) {
        if (err.fatalAuth) {
          onStatus('auth_failed', { error: err.message });
          stopped = true;
          return;
        }
        scheduleReconnect();
      }
    }, delay);
    if (retryTimer.unref) retryTimer.unref();
  }

  const initial = await dialOnce();

  return {
    name: wsName,
    owner: initial.owner,
    isConnected: () => Boolean(currentWs && currentWs.readyState === 1),
    close: () => {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (currentWs) currentWs.close(1000, 'bye');
    }
  };
}
