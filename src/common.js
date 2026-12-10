import os from 'node:os';
import path from 'node:path';

export const HOST_NAME = 'dev.clio.browser';
export const EXTENSION_ID = 'jcdcbcoblcnodogonfbamkimgfljehop';
export const VERSION = '0.1.0';

export function stateDir() {
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'dev.clio.browser');
}

export function socketPath() {
  return process.env.CLIO_BROWSER_SOCKET || path.join(stateDir(), 'bridge.sock');
}

// Newline-delimited JSON over a stream.
export function lineReader(stream, onMessage) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      onMessage(msg);
    }
  });
}
