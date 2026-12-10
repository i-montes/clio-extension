// Registers the native messaging host for every Chromium-based browser found.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_NAME, EXTENSION_ID } from './common.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function browserDirs() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    const base = path.join(home, 'Library', 'Application Support');
    return ['Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Canary', 'Chromium', 'BraveSoftware/Brave-Browser', 'Microsoft Edge', 'Vivaldi']
      .map((d) => path.join(base, d));
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return ['google-chrome', 'google-chrome-beta', 'google-chrome-unstable', 'chromium', 'BraveSoftware/Brave-Browser', 'microsoft-edge', 'vivaldi']
    .map((d) => path.join(base, d));
}

function launcherPath() {
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'dev.clio.browser', 'clio-browser-host');
}

export function install({ extensionId = EXTENSION_ID } = {}) {
  const launcher = launcherPath();
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  const entry = path.join(ROOT, 'bin', 'clio-browser.js');
  fs.writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${entry}" host "$@"\n`, { mode: 0o755 });

  const manifest = {
    name: HOST_NAME,
    description: 'Clio browser bridge',
    path: launcher,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
  const done = [];
  const failed = [];
  for (const dir of browserDirs()) {
    if (!fs.existsSync(dir)) continue;
    try {
      const target = path.join(dir, 'NativeMessagingHosts');
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, `${HOST_NAME}.json`), JSON.stringify(manifest, null, 2) + '\n');
      done.push(dir);
    } catch (e) {
      failed.push(`${dir}: ${e.code || e.message}`);
    }
  }
  return { launcher, browsers: done, failed, extensionDir: path.join(ROOT, 'extension'), extensionId };
}

export function uninstall() {
  const removed = [];
  for (const dir of browserDirs()) {
    const f = path.join(dir, 'NativeMessagingHosts', `${HOST_NAME}.json`);
    if (fs.existsSync(f)) { fs.unlinkSync(f); removed.push(f); }
  }
  const launcher = launcherPath();
  if (fs.existsSync(launcher)) { fs.unlinkSync(launcher); removed.push(launcher); }
  return removed;
}
