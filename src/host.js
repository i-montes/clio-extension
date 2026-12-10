// Native messaging host. Chrome starts it when the extension connects.
// It relays between the extension (stdin/stdout, 4-byte length framing)
// and local clients (a Unix socket only the user can open).
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { socketPath, lineReader, VERSION } from './common.js';

export function runHost() {
  const sock = socketPath();
  fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });

  const clients = new Map(); // global id -> { socket, id }
  let nextId = 1;
  let ownIno = null;

  // ---- extension side
  const toExtension = (msg) => {
    const body = Buffer.from(JSON.stringify(msg), 'utf8');
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length, 0);
    process.stdout.write(Buffer.concat([head, body]));
  };

  let inBuf = Buffer.alloc(0);
  process.stdin.on('data', (chunk) => {
    inBuf = Buffer.concat([inBuf, chunk]);
    while (inBuf.length >= 4) {
      const len = inBuf.readUInt32LE(0);
      if (inBuf.length < 4 + len) break;
      const body = inBuf.subarray(4, 4 + len).toString('utf8');
      inBuf = inBuf.subarray(4 + len);
      let msg;
      try { msg = JSON.parse(body); } catch { continue; }
      fromExtension(msg);
    }
  });
  process.stdin.on('end', shutdown);
  process.stdin.on('error', shutdown);

  function fromExtension(msg) {
    if (msg.type === 'hello') { toExtension({ type: 'hello', version: VERSION }); return; }
    const pending = clients.get(msg.id);
    if (!pending) return;
    clients.delete(msg.id);
    const { socket, id } = pending;
    if (!socket.destroyed) socket.write(JSON.stringify({ ...msg, id }) + '\n');
  }

  // ---- client side
  try { fs.unlinkSync(sock); } catch {}
  const server = net.createServer((socket) => {
    lineReader(socket, (msg) => {
      if (msg.method === 'ping') {
        socket.write(JSON.stringify({ id: msg.id, result: { ok: true, version: VERSION, pid: process.pid } }) + '\n');
        return;
      }
      if (msg.tool === 'upload_file' && Array.isArray(msg.args?.paths)) {
        // The browser reads these files, so check them here, where the browser runs.
        msg.args.paths = msg.args.paths.map((p) => path.resolve(String(p).replace(/^~(?=\/|$)/, os.homedir())));
        const missing = msg.args.paths.filter((p) => !fs.existsSync(p));
        if (missing.length) {
          socket.write(JSON.stringify({ id: msg.id, error: `File not found: ${missing.join(', ')}` }) + '\n');
          return;
        }
      }
      const gid = nextId++;
      clients.set(gid, { socket, id: msg.id });
      toExtension({ id: gid, tool: msg.tool, args: msg.args || {} });
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      for (const [gid, p] of clients) if (p.socket === socket) clients.delete(gid);
    });
  });
  const old = process.umask(0o177);
  server.listen(sock, () => {
    process.umask(old);
    try { ownIno = fs.statSync(sock).ino; } catch {}
  });
  server.on('error', (e) => { process.stderr.write(`clio-browser host: ${e.message}\n`); });

  function shutdown() {
    try { if (ownIno && fs.statSync(sock).ino === ownIno) fs.unlinkSync(sock); } catch {}
    process.exit(0);
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
