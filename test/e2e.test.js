// End-to-end: a throwaway headless Chrome loads the extension, the native host
// starts on a private socket, and every tool is driven through the real bridge.
// Needs Chrome/Chromium (set CHROME=/path/to/chrome if it is not found).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { startBrowser, findChrome, ROOT } from './harness.js';

const chromePath = findChrome();
let client, base, tmp, stop;

before(async () => {
  if (!chromePath) return;
  ({ client, base, tmp, stop } = await startBrowser());
});

after(() => stop?.());

const call = async (tool, args) => {
  const r = await client.call(tool, args);
  return r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
};
const refFor = (snap, re) => {
  const line = snap.split('\n').find((l) => re.test(l));
  assert.ok(line, `no line matches ${re} in:\n${snap}`);
  return /\[ref=([^\]]+)\]/.exec(line)[1];
};
const evalJs = (expression) => call('evaluate', { expression });

test('opens a tab and snapshots it', { skip: !chromePath }, async () => {
  const out = await call('tab_open', { url: `${base}/form.html`, snapshot: true });
  assert.match(out, /heading "Signup"/);
  assert.match(out, /textbox "Name" \[ref=e\d+\]/);
  assert.match(out, /combobox "Country" \[ref=e\d+\].*options=/);
  assert.match(out, /button "Shadow button"/);
  assert.match(out, /## frame f\d+ — http:\/\/127\.0\.0\.1/);
  assert.match(out, /## frame f\d+ — http:\/\/localhost.*cross=1/);
  const tabs = await call('tabs_list', {});
  assert.match(tabs, /Fixture form .*working/);
});

test('fills a form and submits it', { skip: !chromePath }, async () => {
  const s = await call('snapshot', {});
  const out = await call('fill_form', {
    fields: [
      { ref: refFor(s, /textbox "Name"/), value: 'Ivan' },
      { ref: refFor(s, /textbox "Email"/), value: 'i@example.com' },
      { ref: refFor(s, /textbox "Password"/), value: 'secret' },
      { ref: refFor(s, /textbox "Bio"/), value: 'line' },
      { ref: refFor(s, /combobox "Country"/), value: 'Mexico' },
      { ref: refFor(s, /checkbox "I agree"/), value: true },
      { ref: refFor(s, /radio "Pro"/), value: true },
      { ref: refFor(s, /textbox "Notes"/), value: 'rich text' },
    ],
    submit: true,
  });
  assert.match(out, /form submitted/);
  assert.doesNotMatch(out, /secret/);
  const v = JSON.parse(JSON.parse(await evalJs(`JSON.stringify({ ...Object.fromEntries(new FormData(document.getElementById('f'))), notes: document.getElementById('notes').innerText, sub: document.getElementById('submitted').textContent })`)));
  assert.deepEqual(v, { name: 'Ivan', email: 'i@example.com', pw: 'secret', bio: 'line', country: 'mx', terms: 'on', plan: 'pro', notes: 'rich text', sub: 'submitted:Ivan' });
});

test('clicks with real mouse events, double click, shadow DOM and frames', { skip: !chromePath }, async () => {
  let s = await call('snapshot', {});
  await call('click', { ref: refFor(s, /button "Click me"/) });
  await call('click', { ref: refFor(s, /button "Clicked 1"|button "Click me"/) });
  assert.equal(await evalJs(`document.getElementById('counter').textContent`), '"Clicked 2"');
  assert.equal(await evalJs(`navigator.userActivation.hasBeenActive`), 'true');
  await call('click', { ref: refFor(s, /button "Double click me"/), click_count: 2 });
  assert.equal(await evalJs(`document.getElementById('dbl').textContent`), '"Double!"');
  await call('click', { ref: refFor(s, /button "Shadow button"/) });
  s = await call('snapshot', {});
  assert.match(s, /button "shadow ok"/);
  const frameBtn = s.split('\n').filter((l) => /button "Frame button"/.test(l)).map((l) => /\[ref=([^\]]+)\]/.exec(l)[1]);
  assert.equal(frameBtn.length, 2);
  for (const r of frameBtn) await call('click', { ref: r });
  s = await call('snapshot', { query: 'frame clicked' });
  assert.equal((s.match(/button "frame clicked"/g) || []).length, 2, s);
});

test('warns when an element is covered', { skip: !chromePath }, async () => {
  const s = await call('snapshot', { query: 'Under veil' });
  const out = await call('click', { ref: refFor(s, /button "Under veil"/) });
  assert.match(out, /warning: covered/);
});

test('types, presses keys and shortcuts', { skip: !chromePath }, async () => {
  const s = await call('snapshot', { query: 'Key log' });
  const ref = refFor(s, /textbox "Key log"/);
  await call('type', { ref, text: 'abc' });
  await call('type', { ref, text: 'xy', slowly: true });
  assert.equal(await evalJs(`document.getElementById('keys').value`), '"abcxy"');
  await call('press_key', { keys: 'Control+a Backspace' });
  assert.equal(await evalJs(`document.getElementById('keys').value`), '""');
  await call('type', { ref, text: 'new', clear: true });
  await call('press_key', { keys: 'ArrowLeft Shift+Home' });
  const keys = JSON.parse(await evalJs(`window.__keys`));
  assert.ok(keys.includes('x') && keys.includes('a+ctrl') && keys.includes('Backspace') && keys.includes('ArrowLeft') && keys.includes('Home'), keys.join(','));
});

test('uploads files to inputs and to custom buttons', { skip: !chromePath }, async () => {
  const f = path.join(tmp, 'hello.txt');
  fs.writeFileSync(f, 'hi');
  let s = await call('snapshot', { query: 'Attach' });
  await call('upload_file', { ref: refFor(s, /"Attach"/), paths: [f] });
  assert.equal(await evalJs(`document.getElementById('fname').textContent`), '"hello.txt"');
  s = await call('snapshot', { query: 'Choose file' });
  await call('upload_file', { ref: refFor(s, /button "Choose file"/), paths: [f] });
  assert.equal(await evalJs(`document.getElementById('fname2').textContent`), '"hello.txt"');
  await assert.rejects(client.call('upload_file', { ref: 'e1', paths: [path.join(tmp, 'nope.txt')] }), /File not found/);
});

test('handles dialogs without hanging', { skip: !chromePath }, async () => {
  const s = await call('snapshot', { query: 'Ask' });
  const out = await call('click', { ref: refFor(s, /button "Ask"/) });
  assert.match(out, /confirm dialog open: "Sure\?"/);
  await assert.rejects(client.call('snapshot', {}), /dialog is open/);
  await call('handle_dialog', { accept: true });
  assert.equal(await evalJs(`document.getElementById('dlg').textContent`), '"yes"');
});

test('drags with HTML drag and drop', { skip: !chromePath }, async () => {
  const s = await call('snapshot', { mode: 'full', query: 'Drag me' });
  const s2 = await call('snapshot', { query: 'Drop zone' });
  const box = JSON.parse(await evalJs(`(() => { const r = document.getElementById('drag').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`));
  const out = await call('drag', { from_x: box.x, from_y: box.y, to_ref: refFor(s2, /region "Drop zone"/) });
  assert.match(out, /dragged/);
  assert.equal(await evalJs(`document.getElementById('drop').textContent`), '"dropped:moved"');
  void s;
});

test('waits for text, scrolls, screenshots', { skip: !chromePath }, async () => {
  let s = await call('snapshot', { query: 'Load later' });
  await call('click', { ref: refFor(s, /button "Load later"/) });
  await call('wait_for', { text: 'Loaded later', timeout: 5 });
  await assert.rejects(client.call('wait_for', { text: 'never appears', timeout: 1 }), /Timed out/);
  const sc = await call('scroll', { dy: 600 });
  assert.match(sc, /page now at y=\d+/);
  assert.notEqual(await evalJs('scrollY'), '0');
  s = await call('snapshot', { query: 'Bottom button' });
  await call('scroll', { ref: refFor(s, /button "Bottom button"/), into_view: true });
  const shot = await client.call('screenshot', {});
  const img = shot.content.find((c) => c.type === 'image');
  assert.equal(img.mimeType, 'image/jpeg');
  const buf = Buffer.from(img.data, 'base64');
  assert.equal(buf[0], 0xff);
  const png = await client.call('screenshot', { format: 'png', max_width: 640 });
  const pbuf = Buffer.from(png.content[0].data, 'base64');
  assert.equal(pbuf.readUInt32BE(16), 640, 'png width');
  const el = await client.call('screenshot', { ref: refFor(s, /button "Bottom button"/), format: 'png' });
  assert.ok(Buffer.from(el.content[0].data, 'base64').readUInt32BE(16) < 300);
});

test('navigates, reads text, console and network', { skip: !chromePath }, async () => {
  await call('network_requests', {});
  await call('console_logs', {});
  let out = await call('navigate', { url: `${base}/page2.html` });
  assert.match(out, /Second page/);
  const t = await call('get_text', {});
  assert.match(t, /# Second page/);
  assert.match(t, /\[link back\]\(http:\/\/127\.0\.0\.1:\d+\/form\.html\)/);
  assert.match(t, /- Two\n {2}- Two point one/);
  assert.match(t, /\| Ana \| 30 \|/);
  const logs = await call('console_logs', { level: 'error' });
  assert.match(logs, /page2 problem/);
  const net = await call('network_requests', { filter: 'page2' });
  assert.match(net, /GET 200 Document .*page2\.html/);
  out = await call('navigate', { url: 'back' });
  assert.match(out, /Fixture form/);
});

test('batch runs steps in one call', { skip: !chromePath }, async () => {
  const s = await call('snapshot', { query: 'Name' });
  const out = await call('batch', {
    actions: [
      { tool: 'fill_form', args: { fields: [{ ref: refFor(s, /textbox "Name"/), value: 'Batch' }] } },
      { tool: 'evaluate', args: { expression: 'document.getElementById("name").value' } },
      { tool: 'nope' },
    ],
  });
  assert.match(out, /1\. fill_form: filled/);
  assert.match(out, /2\. evaluate: "Batch"/);
  assert.match(out, /3\. nope: unknown tool/);
});

test('the MCP server lists tools and calls them', { skip: !chromePath }, async () => {
  const mcp = spawn(process.execPath, [path.join(ROOT, 'bin', 'clio-browser.js'), 'mcp'], { stdio: ['pipe', 'pipe', 'inherit'], env: process.env });
  const replies = new Map();
  let buf = '';
  mcp.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); replies.get(m.id)?.(m); }
  });
  const rpc = (id, method, params) => new Promise((r) => { replies.set(id, r); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const list = await rpc(2, 'tools/list', {});
  assert.ok(list.result.tools.find((t) => t.name === 'snapshot' && t.annotations.readOnlyHint));
  const r = await rpc(3, 'tools/call', { name: 'tabs_list', arguments: {} });
  assert.match(r.result.content[0].text, /Fixture form/);
  const bad = await rpc(4, 'tools/call', { name: 'click', arguments: { ref: 'zzz' } });
  assert.equal(bad.result.isError, true);
  mcp.kill();
});
