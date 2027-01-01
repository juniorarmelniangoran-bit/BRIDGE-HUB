import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
/** Close code sent to a connector when another one registers a folder under the same name. */
export const WS_REPLACED = 4000;
// How long the other side gets to finish closing. Without a limit, a peer that vanished keeps the socket open.
const CLOSE_TIMEOUT_MS = 2_000;
// Long enough for a free hosting plan that has to wake its server up first.
const HANDSHAKE_TIMEOUT_MS = 90_000;

function encodeFrame(opcode, payloadBuffer, mask = false) {
  const payload = Buffer.isBuffer(payloadBuffer) ? payloadBuffer : Buffer.from(payloadBuffer || '');
  const length = payload.length;
  let headerLength = 2;
  if (length >= 126 && length < 65536) headerLength += 2;
  else if (length >= 65536) headerLength += 8;

  const frame = Buffer.allocUnsafe(headerLength + (mask ? 4 : 0) + length);
  frame[0] = 0x80 | (opcode & 0x0f);

  let offset = 2;
  if (length < 126) {
    frame[1] = (mask ? 0x80 : 0) | length;
  } else if (length < 65536) {
    frame[1] = (mask ? 0x80 : 0) | 126;
    frame.writeUInt16BE(length, 2);
    offset = 4;
  } else {
    frame[1] = (mask ? 0x80 : 0) | 127;
    frame.writeBigUInt64BE(BigInt(length), 2);
    offset = 10;
  }

  if (mask) {
    const maskKey = crypto.randomBytes(4);
    maskKey.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < length; i++) frame[offset + i] = payload[i] ^ maskKey[i & 3];
  } else {
    payload.copy(frame, offset);
  }
  return frame;
}

export class SimpleWebSocket extends EventEmitter {
  constructor(socket, { isClient = false, maxPayloadBytes = 16 * 1024 * 1024 } = {}) {
    super();
    this.socket = socket;
    this.isClient = isClient;
    this.maxPayloadBytes = maxPayloadBytes;
    this.readyState = 1;
    this.closeCode = null;
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentBytes = 0;
    this._fragmentOpcode = null;
    this._closeTimer = null;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => {
      clearTimeout(this._closeTimer);
      if (this.readyState !== 3) {
        this.readyState = 3;
        this.emit('close', this.closeCode ?? 1006);
      }
    });
    socket.on('error', (err) => this.emit('error', err));
  }

  sendJSON(obj) {
    if (this.readyState !== 1) return;
    this.socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), this.isClient));
  }

  ping(data = '') {
    if (this.readyState !== 1) return;
    this.socket.write(encodeFrame(0x9, Buffer.from(data), this.isClient));
  }

  close(code = 1000, reason = '') {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    this.closeCode = code;
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this.socket.write(encodeFrame(0x8, payload, this.isClient));
    } catch {}
    this.socket.end();
    this._closeTimer = setTimeout(() => this.socket.destroy(), CLOSE_TIMEOUT_MS);
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
  }

  _onData(chunk) {
    // Once closing, whatever the peer still sends is dropped instead of piling up in memory.
    if (this.readyState !== 1) return;
    this._buffer = Buffer.concat([this._buffer, chunk]);
    while (this._buffer.length >= 2) {
      const b1 = this._buffer[0];
      const b2 = this._buffer[1];
      const fin = (b1 & 0x80) !== 0;
      const opcode = b1 & 0x0f;
      const masked = (b2 & 0x80) !== 0;
      let len = b2 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this._buffer.length < 4) return;
        len = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this._buffer.length < 10) return;
        const big = this._buffer.readBigUInt64BE(2);
        if (big > BigInt(this.maxPayloadBytes)) return this.close(1009, 'Too large');
        len = Number(big);
        offset = 10;
      }
      if (len > this.maxPayloadBytes) return this.close(1009, 'Too large');

      const total = offset + (masked ? 4 : 0) + len;
      if (this._buffer.length < total) return;

      let payload = this._buffer.subarray(offset + (masked ? 4 : 0), total);
      if (masked) {
        const key = this._buffer.subarray(offset, offset + 4);
        const out = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) out[i] = payload[i] ^ key[i & 3];
        payload = out;
      } else {
        payload = Buffer.from(payload);
      }

      this._buffer = this._buffer.subarray(total);
      if (opcode === 0x8) {
        if (payload.length >= 2) this.closeCode = payload.readUInt16BE(0);
        return this.close(this.closeCode || 1000);
      }
      if (opcode === 0x9) {
        if (this.readyState === 1) this.socket.write(encodeFrame(0xa, payload, this.isClient));
        continue;
      }
      if (opcode === 0xa) {
        this.emit('pong', payload);
        continue;
      }

      if (opcode !== 0x0) {
        this._fragmentOpcode = opcode;
        this._fragments = [];
        this._fragmentBytes = 0;
      }
      this._fragments.push(payload);
      this._fragmentBytes += payload.length;
      if (this._fragmentBytes > this.maxPayloadBytes) return this.close(1009, 'Too large');
      if (fin) {
        const full = Buffer.concat(this._fragments);
        const op = this._fragmentOpcode;
        this._fragments = [];
        this._fragmentOpcode = null;
        if (op === 0x1) this.emit('message', full.toString('utf8'));
      }
    }
  }
}

export function attachWebSocketServer(httpServer, { pathPrefix = '/ws', onConnection }) {
  httpServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (!url.pathname.startsWith(pathPrefix)) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      return socket.destroy();
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      return socket.destroy();
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const ws = new SimpleWebSocket(socket, { isClient: false });
    onConnection(ws, req, url);
    // After onConnection, or the first message would be emitted before anyone listens.
    if (head?.length) ws._onData(head);
  });
}

export function connectWebSocket(urlString, { timeoutMs = HANDSHAKE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const isSecure = parsed.protocol === 'wss:' || parsed.protocol === 'https:';
    const transport = isSecure ? https : http;
    const wsKey = crypto.randomBytes(16).toString('base64');

    const req = transport.request({
      hostname: parsed.hostname,
      port: parsed.port || (isSecure ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': wsKey
      }
    });

    const timer = setTimeout(() => req.destroy(new Error('Timed out while connecting.')), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('upgrade', (res, socket, head) => {
      clearTimeout(timer);
      const expected = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
      if (res.headers['sec-websocket-accept'] !== expected) {
        socket.destroy();
        return reject(new Error('Invalid WebSocket handshake.'));
      }
      const ws = new SimpleWebSocket(socket, { isClient: true });
      if (head?.length) {
        // Give the caller time to attach its listeners before the first message is read.
        socket.pause();
        socket.unshift(head);
        setImmediate(() => socket.resume());
      }
      resolve(ws);
    });
    req.on('response', (res) => {
      reject(new Error(`WebSocket refused (HTTP ${res.statusCode})`));
      // The answer is not read, so the socket would stay open, one more at each reconnection attempt.
      req.destroy();
    });
    req.on('error', reject);
    req.end();
  });
}
