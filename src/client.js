// Client for the host's Unix socket. One persistent connection, reconnects on demand.
import net from 'node:net';
import { socketPath, lineReader } from './common.js';

export class BridgeClient {
  constructor({ timeoutMs = 90_000 } = {}) {
    this.timeoutMs = timeoutMs;
    this.socket = null;
    this.pending = new Map();
    this.nextId = 1;
  }

  connect() {
    if (this.socket && !this.socket.destroyed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const s = net.createConnection(socketPath());
      s.once('connect', () => { this.socket = s; resolve(); });
      s.once('error', (e) => {
        if (this.socket !== s) {
          reject(new Error(
            e.code === 'ENOENT' || e.code === 'ECONNREFUSED'
              ? 'The browser is not connected: open Chrome/Chromium with the Clio extension enabled (run `clio-browser install` once if you have not).'
              : e.message));
        }
      });
      s.on('close', () => {
        if (this.socket === s) this.socket = null;
        for (const [, p] of this.pending) p.reject(new Error('The browser disconnected.'));
        this.pending.clear();
      });
      lineReader(s, (msg) => {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error));
        else p.resolve(msg.result);
      });
    });
  }

  async request(payload) {
    await this.connect();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Timed out waiting for the browser.'));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(JSON.stringify({ id, ...payload }) + '\n');
    });
  }

  call(tool, args = {}) { return this.request({ tool, args }); }
  ping() { return this.request({ method: 'ping' }); }
  close() { this.socket?.end(); }
}
