#!/usr/bin/env node
// clio-browser: CLI, MCP server and native host in one entry point.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOLS, TOOL_NAMES } from '../src/tools.js';
import { VERSION } from '../src/common.js';

const [cmd, ...rest] = process.argv.slice(2);

const HELP = `clio-browser ${VERSION} — drive Chrome/Chromium through the Clio extension

  clio-browser install            register the native host (then load extension/ unpacked)
  clio-browser uninstall          remove it
  clio-browser status             is the browser connected?
  clio-browser mcp                run the MCP server on stdio
  clio-browser tools [name]       list tools, or show one tool's arguments
  clio-browser <tool> [json]      call a tool, e.g.
      clio-browser snapshot
      clio-browser click '{"ref":"e12"}'
      clio-browser navigate url=https://example.com
  Options for tool calls: --out <file> (where to save an image), --json (raw result)`;

function parseArgs(list) {
  const args = {};
  const opts = {};
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === '--out') { opts.out = list[++i]; continue; }
    if (a === '--json') { opts.json = true; continue; }
    if (a.startsWith('{')) { Object.assign(args, JSON.parse(a)); continue; }
    const eq = a.indexOf('=');
    if (eq > 0) {
      const k = a.slice(0, eq);
      const v = a.slice(eq + 1);
      try { args[k] = JSON.parse(v); } catch { args[k] = v; }
      continue;
    }
    throw new Error(`Cannot read argument: ${a} (use key=value or a JSON object)`);
  }
  return { args, opts };
}

async function main() {
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') { console.log(HELP); return; }
  if (cmd === '--version' || cmd === '-v') { console.log(VERSION); return; }

  if (cmd === 'host') { (await import('../src/host.js')).runHost(); return; }
  if (cmd === 'mcp') { (await import('../src/mcp.js')).runMcp(); return; }

  if (cmd === 'install') {
    const r = (await import('../src/install.js')).install();
    console.log(`Native host: ${r.launcher}`);
    console.log(r.browsers.length ? `Registered for:\n  ${r.browsers.join('\n  ')}` : 'No Chromium-based browser profile found.');
    if (r.failed.length) console.log(`Could not register for:\n  ${r.failed.join('\n  ')}`);
    console.log(`\nNow open chrome://extensions, turn on Developer mode, "Load unpacked" and pick:\n  ${r.extensionDir}\nExtension id: ${r.extensionId}`);
    return;
  }
  if (cmd === 'uninstall') {
    const removed = (await import('../src/install.js')).uninstall();
    console.log(removed.length ? `Removed:\n  ${removed.join('\n  ')}` : 'Nothing to remove.');
    return;
  }
  if (cmd === 'tools') {
    if (rest[0]) {
      const t = TOOLS.find((x) => x.name === rest[0]);
      if (!t) throw new Error(`Unknown tool: ${rest[0]}`);
      console.log(`${t.name}: ${t.description}`);
      for (const [k, v] of Object.entries(t.inputSchema.properties)) {
        const req = t.inputSchema.required?.includes(k) ? ' (required)' : '';
        console.log(`  ${k}${req}: ${v.type || 'any'}${v.enum ? ` [${v.enum.join('|')}]` : ''}${v.description ? ` — ${v.description}` : ''}`);
      }
    } else {
      for (const t of TOOLS) console.log(`${t.name.padEnd(17)} ${t.description}`);
    }
    return;
  }

  const { BridgeClient } = await import('../src/client.js');
  const client = new BridgeClient();
  try {
    if (cmd === 'status') {
      const r = await client.ping();
      console.log(`connected (host ${r.version}, pid ${r.pid})`);
      return;
    }
    if (!TOOL_NAMES.has(cmd)) throw new Error(`Unknown command or tool: ${cmd}. Try: clio-browser tools`);
    const { args, opts } = parseArgs(rest);
    const result = await client.call(cmd, args);
    if (opts.json) { console.log(JSON.stringify(result)); return; }
    let n = 0;
    for (const c of result?.content || []) {
      if (c.type === 'text') console.log(c.text);
      else if (c.type === 'image') {
        const ext = c.mimeType.split('/')[1].replace('jpeg', 'jpg');
        let file = opts.out;
        if (!file || n > 0) {
          const dir = path.join(os.tmpdir(), 'clio-browser');
          fs.mkdirSync(dir, { recursive: true });
          file = path.join(dir, `shot-${Date.now()}-${n}.${ext}`);
        }
        fs.writeFileSync(file, Buffer.from(c.data, 'base64'));
        console.log(`image: ${file}`);
        n++;
      }
    }
  } finally {
    client.close();
  }
}

main().catch((e) => { console.error(`error: ${e.message || e}`); process.exit(1); });
