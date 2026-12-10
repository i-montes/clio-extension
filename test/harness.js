// Starts a throwaway headless Chrome with the extension and its native host on a
// private socket, plus a server for the fixture pages.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'test', 'fixtures');

export function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  for (const c of ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser', 'brave']) {
    try { return execFileSync('which', [c], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch {}
  }
  return null;
}

export async function startBrowser({ headless = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clio-e2e-'));
  const socket = path.join(tmp, 'bridge.sock');
  process.env.CLIO_BROWSER_SOCKET = socket;

  const server = http.createServer((req, res) => {
    const f = path.join(FIX, path.basename(new URL(req.url, 'http://x').pathname) || 'form.html');
    if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(f));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const launcher = path.join(tmp, 'host.sh');
  fs.writeFileSync(launcher, `#!/bin/sh\nCLIO_BROWSER_SOCKET="${socket}" exec "${process.execPath}" "${path.join(ROOT, 'bin', 'clio-browser.js')}" host\n`, { mode: 0o755 });
  const profile = path.join(tmp, 'profile');
  fs.mkdirSync(path.join(profile, 'NativeMessagingHosts'), { recursive: true });
  fs.writeFileSync(path.join(profile, 'NativeMessagingHosts', 'dev.clio.browser.json'), JSON.stringify({
    name: 'dev.clio.browser', description: 'test', path: launcher, type: 'stdio',
    allowed_origins: ['chrome-extension://jcdcbcoblcnodogonfbamkimgfljehop/'],
  }));

  const chrome = spawn(findChrome(), [
    ...(headless ? ['--headless=new'] : []), `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--silent-debugger-extension-api',
    '--window-size=1280,900', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });

  const extensionId = await new Promise((resolve, reject) => {
    let buf = '';
    chrome.stdio[4].on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\0')) >= 0) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (msg.id === 1) msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result.id);
      }
    });
    chrome.stdio[3].write(JSON.stringify({ id: 1, method: 'Extensions.loadUnpacked', params: { path: path.join(ROOT, 'extension') } }) + '\0');
  });

  for (let i = 0; i < 100 && !fs.existsSync(socket); i++) await new Promise((r) => setTimeout(r, 100));
  const { BridgeClient } = await import('../src/client.js');
  const client = new BridgeClient({ timeoutMs: 30000 });
  await client.ping();

  const stop = () => {
    client.close();
    chrome.kill('SIGKILL');
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  return { client, base, tmp, extensionId, stop };
}
