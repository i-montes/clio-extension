// Clio Browser service worker: talks to the native host and carries out tools.
// Real input goes through the DevTools protocol (chrome.debugger); page reading
// and ref resolution go through the content script.

const HOST = 'dev.clio.browser';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ state
let port = null;
let hostConnected = false;
let backoff = 500;
let currentTabId = null;
let paused = false;
const groups = new Map(); // windowId -> Clio tab group id

const ready = (async () => {
  const s = await chrome.storage.session.get(['currentTabId', 'groups']).catch(() => ({}));
  if (typeof s.currentTabId === 'number') currentTabId = s.currentTabId;
  for (const [w, g] of Object.entries(s.groups || {})) groups.set(+w, g);
  paused = !!(await chrome.storage.local.get('paused')).paused;
  updateBadge();
})();

function setCurrent(id) {
  currentTabId = id;
  chrome.storage.session.set({ currentTabId: id }).catch(() => {});
}

function updateBadge() {
  chrome.action.setBadgeBackgroundColor({ color: paused ? '#8a3b2e' : '#c48c40' });
  chrome.action.setBadgeText({ text: paused ? 'off' : hostConnected ? '' : '…' });
  chrome.action.setTitle({ title: `Clio Browser — ${paused ? 'paused' : hostConnected ? 'connected' : 'waiting for Clio\'s host'}` });
}

async function setPaused(v) {
  paused = v;
  await chrome.storage.local.set({ paused: v });
  updateBadge();
}

// ------------------------------------------------------------------ native host
function connect() {
  if (port) return;
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch (e) {
    port = null;
    scheduleReconnect();
    return;
  }
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    port = null;
    hostConnected = false;
    updateBadge();
    scheduleReconnect();
  });
  port.postMessage({ type: 'hello' });
}
function scheduleReconnect() {
  setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, 30000);
}

async function onHostMessage(msg) {
  if (msg.type === 'hello') { hostConnected = true; backoff = 500; updateBadge(); return; }
  const { id, tool, args } = msg;
  if (id == null) return;
  try {
    await ready;
    if (paused) throw new Error('The user paused Clio in the browser (Stop button or extension popup). Ask them to resume it.');
    const result = await runTool(tool, args || {});
    port?.postMessage({ id, result });
  } catch (e) {
    port?.postMessage({ id, error: String(e?.message || e) });
  }
}

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(async () => {
  connect();
  // Inject into tabs that were open before the extension loaded.
  for (const t of await chrome.tabs.query({})) {
    if (!/^(https?|file):/.test(t.url || '')) continue;
    chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['content.js'] }).catch(() => {});
  }
});
chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => connect());
connect();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'clio-pause') { setPaused(true); sendResponse(true); return false; }
  if (msg?.type === 'clio-set-paused') { setPaused(!!msg.paused).then(() => sendResponse(true)); return true; }
  if (msg?.type === 'clio-status') {
    ready.then(() => sendResponse({ hostConnected, paused, currentTabId, attached: [...attached.keys()] }));
    return true;
  }
  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attached.delete(tabId);
  if (tabId === currentTabId) setCurrent(null);
});

// ------------------------------------------------------------------ results
const text = (s) => ({ content: [{ type: 'text', text: s }] });

// ------------------------------------------------------------------ tabs
async function targetTab(tabId) {
  if (tabId != null) {
    try { return await chrome.tabs.get(tabId); } catch { throw new Error(`No tab with id ${tabId}. Use tabs_list.`); }
  }
  if (currentTabId != null) {
    try { return await chrome.tabs.get(currentTabId); } catch { setCurrent(null); }
  }
  let [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true, windowType: 'normal' });
  if (!t) [t] = await chrome.tabs.query({ active: true, windowType: 'normal' });
  if (!t) throw new Error('No open tab. Use tab_open.');
  return t;
}

function waitLoad(tabId, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let sawLoading = false;
    const done = () => { chrome.tabs.onUpdated.removeListener(listener); clearTimeout(timer); clearTimeout(grace); resolve(); };
    const listener = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') sawLoading = true;
      if (info.status === 'complete' && sawLoading) done();
    };
    chrome.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(done, timeoutMs);
    // If no navigation starts soon, stop waiting once the tab is complete.
    const grace = setTimeout(async () => {
      if (sawLoading) return;
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (!t || t.status === 'complete') done();
      else sawLoading = true;
    }, 400);
  });
}

async function settle(tabId) {
  await sleep(80);
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (t && t.status === 'loading') {
    await new Promise((resolve) => {
      const l = (id, info) => { if (id === tabId && info.status === 'complete') { chrome.tabs.onUpdated.removeListener(l); resolve(); } };
      chrome.tabs.onUpdated.addListener(l);
      setTimeout(() => { chrome.tabs.onUpdated.removeListener(l); resolve(); }, 10000);
    });
  }
}

function normalizeUrl(u) {
  if (!u) return 'about:blank';
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return u;
  if (/^(localhost|[\d.]+)(:\d+)?(\/|$)/.test(u)) return 'http://' + u;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/|$)/.test(u)) return 'https://' + u;
  return 'https://www.google.com/search?q=' + encodeURIComponent(u);
}

async function addToGroup(tab) {
  try {
    let gid = groups.get(tab.windowId);
    if (gid != null) {
      try { await chrome.tabGroups.get(gid); } catch { gid = null; }
    }
    gid = await chrome.tabs.group({ tabIds: [tab.id], ...(gid != null ? { groupId: gid } : { createProperties: { windowId: tab.windowId } }) });
    await chrome.tabGroups.update(gid, { title: 'Clio', color: 'orange' });
    groups.set(tab.windowId, gid);
    chrome.storage.session.set({ groups: Object.fromEntries(groups) }).catch(() => {});
  } catch {}
}

async function pageLine(tabId) {
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (!t) return 'tab closed';
  return `page: ${t.title || '(untitled)'} — ${t.url} [tab ${t.id}]`;
}

// ------------------------------------------------------------------ debugger (CDP)
const attached = new Map(); // tabId -> state
const attaching = new Map();

function newState() {
  return { console: [], network: null, dialog: null, contexts: new Map(), waiters: new Set(), drag: null };
}

async function attach(tabId) {
  if (attached.has(tabId)) return attached.get(tabId);
  if (attaching.has(tabId)) return attaching.get(tabId);
  const p = (async () => {
    const target = { tabId };
    try {
      await chrome.debugger.attach(target, '1.3');
    } catch (e) {
      // Maybe still attached from before the worker restarted.
      try { await chrome.debugger.detach(target); await chrome.debugger.attach(target, '1.3'); } catch {
        const t = await chrome.tabs.get(tabId).catch(() => null);
        throw new Error(/^(chrome|edge|brave|about|devtools|chrome-extension):/.test(t?.url || '') || (t?.url || '').startsWith('https://chromewebstore.google.com')
          ? `The browser does not let extensions control this page (${t.url}).`
          : `Could not attach to the tab: ${e.message}. Is DevTools open on it?`);
      }
    }
    const st = newState();
    attached.set(tabId, st);
    await Promise.all([
      chrome.debugger.sendCommand(target, 'Page.enable'),
      chrome.debugger.sendCommand(target, 'Runtime.enable'),
      chrome.debugger.sendCommand(target, 'Log.enable').catch(() => {}),
    ]);
    return st;
  })();
  attaching.set(tabId, p);
  try { return await p; } finally { attaching.delete(tabId); }
}

async function cdp(tabId, method, params = {}) {
  await attach(tabId);
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

function emit(st, event, params) {
  for (const w of st.waiters) w(event, params);
}
function waitEvent(st, name, timeoutMs) {
  return new Promise((resolve) => {
    const w = (event, params) => { if (event === name) { st.waiters.delete(w); clearTimeout(t); resolve(params); } };
    const t = setTimeout(() => { st.waiters.delete(w); resolve(null); }, timeoutMs);
    st.waiters.add(w);
  });
}

const pushCapped = (arr, item, cap = 1000) => { arr.push(item); if (arr.length > cap) arr.splice(0, arr.length - cap); };
const remoteToString = (a) => a.type === 'string' ? a.value : a.value !== undefined ? JSON.stringify(a.value) : a.description || a.type;

chrome.debugger.onEvent.addListener((source, method, params) => {
  const st = attached.get(source.tabId);
  if (!st) return;
  switch (method) {
    case 'Page.javascriptDialogOpening': st.dialog = params; break;
    case 'Page.javascriptDialogClosed': st.dialog = null; break;
    case 'Runtime.executionContextCreated': st.contexts.set(params.context.id, params.context); break;
    case 'Runtime.executionContextDestroyed': st.contexts.delete(params.executionContextId); break;
    case 'Runtime.executionContextsCleared': st.contexts.clear(); break;
    case 'Runtime.consoleAPICalled': {
      const frame = params.stackTrace?.callFrames?.[0];
      pushCapped(st.console, { level: params.type, text: params.args.map(remoteToString).join(' '), where: frame ? `${frame.url}:${frame.lineNumber + 1}` : '', time: params.timestamp });
      break;
    }
    case 'Runtime.exceptionThrown': {
      const d = params.exceptionDetails;
      pushCapped(st.console, { level: 'error', text: d.exception?.description || d.text, where: d.url ? `${d.url}:${d.lineNumber + 1}` : '', time: params.timestamp });
      break;
    }
    case 'Log.entryAdded': {
      const e = params.entry;
      pushCapped(st.console, { level: e.level === 'verbose' ? 'debug' : e.level, text: e.text, where: e.url || '', time: e.timestamp });
      break;
    }
    case 'Network.requestWillBeSent':
      if (st.network) {
        st.network.set(params.requestId, { method: params.request.method, url: params.request.url, type: params.type || '', status: null });
        if (st.network.size > 2000) st.network.delete(st.network.keys().next().value);
      }
      break;
    case 'Network.responseReceived':
      if (st.network?.has(params.requestId)) Object.assign(st.network.get(params.requestId), { status: params.response.status, mime: params.response.mimeType, type: params.type });
      break;
    case 'Network.loadingFailed':
      if (st.network?.has(params.requestId)) Object.assign(st.network.get(params.requestId), { failed: params.errorText || 'failed' });
      break;
    case 'Input.dragIntercepted': st.drag = params.data; break;
  }
  emit(st, method, params);
});

chrome.debugger.onDetach.addListener((source) => { attached.delete(source.tabId); });

// While a JS dialog is open the page is frozen: actions that would hang must stop early.
async function guardDialog(tabId) {
  const st = attached.get(tabId);
  if (st?.dialog) throw new Error(`A ${st.dialog.type} dialog is open: "${st.dialog.message}". Use handle_dialog first.`);
}
function dialogNote(tabId) {
  const d = attached.get(tabId)?.dialog;
  return d ? `\n⚠ ${d.type} dialog open: "${d.message}" — use handle_dialog.` : '';
}
async function untilDoneOrDialog(tabId, promise) {
  const st = attached.get(tabId);
  if (!st) return promise;
  const dlg = waitEvent(st, 'Page.javascriptDialogOpening', 60000);
  return Promise.race([promise, dlg]);
}

// ------------------------------------------------------------------ content script
function parseRef(ref) {
  const m = /^(?:f(\d+)\.)?(e\d+)$/.exec(String(ref || '').trim());
  if (!m) throw new Error(`Bad ref "${ref}". Refs look like e12 or f3.e7.`);
  return { frameId: m[1] ? +m[1] : 0, local: m[2] };
}

async function cs(tabId, op, args = {}, frameId = 0, timeoutMs = 15000) {
  const send = () => Promise.race([
    chrome.tabs.sendMessage(tabId, { __clio: true, op, args }, { frameId }),
    sleep(timeoutMs).then(() => { throw new Error(`The page did not answer (${op}).`); }),
  ]);
  let r;
  try {
    r = await send();
  } catch (e) {
    if (/did not answer/.test(e.message)) throw e;
    try {
      await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ['content.js'] });
    } catch (e2) {
      const t = await chrome.tabs.get(tabId).catch(() => null);
      throw new Error(`Cannot read this page (${t?.url || 'unknown'}): ${e2.message}`);
    }
    r = await send();
  }
  if (!r) throw new Error('The page did not answer.');
  if (r.error) throw new Error(r.error);
  return r.result;
}

async function point(tab, args, prefix = '') {
  const ref = args[prefix + 'ref'];
  if (ref) {
    const { frameId, local } = parseRef(ref);
    return cs(tab.id, 'resolve', { ref: local, scroll: true }, frameId);
  }
  const x = args[prefix + 'x'];
  const y = args[prefix + 'y'];
  if (typeof x === 'number' && typeof y === 'number') return { x, y, desc: `point (${Math.round(x)}, ${Math.round(y)})` };
  throw new Error(`Give ${prefix}ref, or ${prefix}x and ${prefix}y.`);
}

function showActivity(tabId, a) {
  return cs(tabId, 'activity', a, 0, 1000).catch(() => {});
}

// ------------------------------------------------------------------ snapshot
async function snapshotText(tab, args = {}) {
  await guardDialog(tab.id);
  const max = args.max_chars || 24000;
  let frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id }).catch(() => null);
  if (!frames || !frames.length) frames = [{ frameId: 0, url: tab.url }];
  frames.sort((a, b) => a.frameId - b.frameId);
  const results = await Promise.all(frames.map((f) =>
    cs(tab.id, 'snapshot', args, f.frameId, f.frameId === 0 ? 15000 : 3000).then((r) => ({ f, r }), (e) => ({ f, e }))));
  const top = results.find((x) => x.f.frameId === 0);
  if (top.e) throw top.e;
  const out = [`page: ${top.r.title || '(untitled)'} — ${top.r.url} [tab ${tab.id}]`];
  const s = top.r.scroll;
  if (s.height > s.viewport) out.push(`scroll: ${s.y}/${s.height - s.viewport}px (viewport ${s.viewport}px)`);
  out.push(...top.r.lines);
  for (const { f, r } of results) {
    if (f.frameId === 0 || !r || !r.lines.length) continue;
    out.push(`## frame f${f.frameId} — ${r.url}`);
    for (const l of r.lines) out.push(l.replace(/\[ref=(e\d+)\]/g, `[ref=f${f.frameId}.$1]`));
  }
  if (out.length <= 2 + (s.height > s.viewport ? 1 : 0)) out.push(args.query ? `(nothing matches "${args.query}")` : '(no interactive elements found; try mode "full" or a screenshot)');
  let txt = out.join('\n');
  if (txt.length > max) txt = txt.slice(0, max) + `\n[cut at ${max} characters — use query, selector or viewport_only to narrow it]`;
  return txt + dialogNote(tab.id);
}

async function finish(tab, summary, args) {
  await settle(tab.id);
  let s = `${summary}\n${await pageLine(tab.id)}${dialogNote(tab.id)}`;
  if (args.snapshot && !attached.get(tab.id)?.dialog) {
    const t = await chrome.tabs.get(tab.id).catch(() => null);
    if (t) s += '\n\n' + await snapshotText(t, {});
  }
  return text(s);
}

// ------------------------------------------------------------------ keyboard
const KEYS = {
  Enter: [13, 'Enter', '\r'], Tab: [9, 'Tab'], Backspace: [8, 'Backspace'], Escape: [27, 'Escape'], Esc: [27, 'Escape'],
  Delete: [46, 'Delete'], Insert: [45, 'Insert'], Home: [36, 'Home'], End: [35, 'End'], PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'],
  ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'], ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'],
  Up: [38, 'ArrowUp'], Down: [40, 'ArrowDown'], Left: [37, 'ArrowLeft'], Right: [39, 'ArrowRight'],
  Space: [32, 'Space', ' '], ' ': [32, 'Space', ' '],
  Shift: [16, 'ShiftLeft'], Control: [17, 'ControlLeft'], Ctrl: [17, 'ControlLeft'], Alt: [18, 'AltLeft'], Meta: [91, 'MetaLeft'], Cmd: [91, 'MetaLeft'],
  CapsLock: [20, 'CapsLock'], ContextMenu: [93, 'ContextMenu'],
};
for (let i = 1; i <= 12; i++) KEYS['F' + i] = [111 + i, 'F' + i];
const MOD_BITS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Shift: 8 };
const PUNCT = { '-': [189, 'Minus'], '=': [187, 'Equal'], '[': [219, 'BracketLeft'], ']': [221, 'BracketRight'], '\\': [220, 'Backslash'], ';': [186, 'Semicolon'], "'": [222, 'Quote'], ',': [188, 'Comma'], '.': [190, 'Period'], '/': [191, 'Slash'], '`': [192, 'Backquote'] };
const EDIT_COMMANDS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo', y: 'redo' };

function keyDef(name, shift) {
  if (KEYS[name]) {
    const [code, c, txt] = KEYS[name];
    const key = c === 'Space' ? ' ' : /^(Shift|Control|Alt|Meta)Left$/.test(c) ? c.slice(0, -4) : c;
    return { keyCode: code, code: c, key, text: txt };
  }
  if (name.length === 1) {
    const ch = name;
    if (/[a-z]/i.test(ch)) {
      const k = shift ? ch.toUpperCase() : ch;
      return { keyCode: ch.toUpperCase().charCodeAt(0), code: 'Key' + ch.toUpperCase(), key: k, text: k };
    }
    if (/[0-9]/.test(ch)) return { keyCode: ch.charCodeAt(0), code: 'Digit' + ch, key: ch, text: ch };
    if (PUNCT[ch]) return { keyCode: PUNCT[ch][0], code: PUNCT[ch][1], key: ch, text: ch };
    return { keyCode: 0, code: '', key: ch, text: ch };
  }
  throw new Error(`Unknown key "${name}".`);
}

async function pressCombo(tabId, combo) {
  const parts = combo === '+' ? ['+'] : combo.split('+').filter(Boolean);
  const mainName = parts.pop();
  const mods = parts;
  let bits = 0;
  for (const m of mods) {
    if (!(m in MOD_BITS)) throw new Error(`Unknown modifier "${m}" in "${combo}".`);
    bits |= MOD_BITS[m];
    const d = keyDef(m);
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', modifiers: bits, windowsVirtualKeyCode: d.keyCode, code: d.code, key: d.key });
  }
  const d = keyDef(mainName, !!(bits & 8));
  const printable = d.text && !(bits & (1 | 2 | 4));
  const commands = [];
  if ((bits & 2 || bits & 4) && EDIT_COMMANDS[mainName.toLowerCase()]) {
    commands.push(bits & 8 && mainName.toLowerCase() === 'z' ? 'redo' : EDIT_COMMANDS[mainName.toLowerCase()]);
  }
  const base = { modifiers: bits, windowsVirtualKeyCode: d.keyCode, code: d.code, key: d.key };
  await untilDoneOrDialog(tabId, cdp(tabId, 'Input.dispatchKeyEvent', { type: printable ? 'keyDown' : 'rawKeyDown', ...base, ...(printable ? { text: d.text, unmodifiedText: d.text } : {}), ...(commands.length ? { commands } : {}) }));
  if (attached.get(tabId)?.dialog) return;
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  for (const m of mods.reverse()) {
    bits &= ~MOD_BITS[m];
    const md = keyDef(m);
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', modifiers: bits, windowsVirtualKeyCode: md.keyCode, code: md.code, key: md.key });
  }
}

async function pressKeys(tabId, keys) {
  for (const combo of keys.trim().split(/\s+/)) {
    await guardDialog(tabId);
    await pressCombo(tabId, combo);
  }
}

// ------------------------------------------------------------------ mouse
const BTN = { left: 'left', right: 'right', middle: 'middle' };
function modBits(list = []) { return list.reduce((b, m) => b | (MOD_BITS[m] || 0), 0); }

async function mouseClick(tabId, x, y, { button = 'left', count = 1, modifiers = 0 } = {}) {
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers });
  for (let i = 1; i <= count; i++) {
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: BTN[button], clickCount: i, modifiers });
    await untilDoneOrDialog(tabId, cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: BTN[button], clickCount: i, modifiers }));
    if (attached.get(tabId)?.dialog) return;
  }
}

// ------------------------------------------------------------------ tools
const tools = {
  async tabs_list({ query }) {
    const wins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal', 'app', 'popup'] });
    const lines = [];
    const q = query?.toLowerCase();
    for (const w of wins) {
      const tabs = w.tabs.filter((t) => !q || `${t.title} ${t.url}`.toLowerCase().includes(q));
      if (!tabs.length) continue;
      lines.push(`window ${w.id}${w.focused ? ' (focused)' : ''}${w.incognito ? ' (incognito)' : ''}:`);
      for (const t of tabs) {
        const marks = [t.active && 'active', t.id === currentTabId && 'working', t.groupId === groups.get(w.id) && t.groupId !== -1 && 'clio', t.pinned && 'pinned', t.audible && 'audio', t.discarded && 'asleep'].filter(Boolean);
        lines.push(`  [${t.id}] ${t.title || '(untitled)'} — ${t.url}${marks.length ? ` (${marks.join(', ')})` : ''}`);
      }
    }
    return text(lines.join('\n') || 'No tabs match.');
  },

  async tab_open({ url, background, group = true, snapshot }) {
    const ref = await targetTab().catch(() => null);
    const tab = await chrome.tabs.create({ url: normalizeUrl(url), active: !background, ...(ref ? { windowId: ref.windowId } : {}) });
    setCurrent(tab.id);
    if (group) await addToGroup(tab);
    if (url) await waitLoad(tab.id);
    return finish(await chrome.tabs.get(tab.id), `opened tab ${tab.id}`, { snapshot });
  },

  async tab_select({ tabId, focus_window, snapshot }) {
    const tab = await targetTab(tabId);
    await chrome.tabs.update(tab.id, { active: true });
    if (focus_window) await chrome.windows.update(tab.windowId, { focused: true });
    setCurrent(tab.id);
    return finish(tab, `working on tab ${tab.id}`, { snapshot });
  },

  async tab_close({ tabIds }) {
    const ids = tabIds?.length ? tabIds : [(await targetTab()).id];
    await chrome.tabs.remove(ids);
    if (ids.includes(currentTabId)) setCurrent(null);
    return text(`closed ${ids.join(', ')}`);
  },

  async navigate({ tabId, url, snapshot }) {
    const tab = await targetTab(tabId);
    await guardDialog(tab.id);
    setCurrent(tab.id);
    const loaded = waitLoad(tab.id);
    if (url === 'back') await chrome.tabs.goBack(tab.id);
    else if (url === 'forward') await chrome.tabs.goForward(tab.id);
    else if (url === 'reload') await chrome.tabs.reload(tab.id);
    else await chrome.tabs.update(tab.id, { url: normalizeUrl(url) });
    await loaded;
    return finish(tab, `navigated (${url})`, { snapshot });
  },

  async snapshot(args) {
    const tab = await targetTab(args.tabId);
    return text(await snapshotText(tab, args));
  },

  async screenshot({ tabId, ref, full_page, format = 'jpeg', quality = 70, max_width = 1280 }) {
    const tab = await targetTab(tabId);
    await guardDialog(tab.id);
    if (!tab.active) { await chrome.tabs.update(tab.id, { active: true }); await sleep(200); }
    const m = await cdp(tab.id, 'Page.getLayoutMetrics');
    const vv = m.cssVisualViewport;
    let clip;
    let note;
    if (ref) {
      const p = await point(tab, { ref });
      clip = { x: vv.pageX + p.rect.x, y: vv.pageY + p.rect.y, width: p.rect.width, height: p.rect.height };
      note = `element ${p.desc}`;
    } else if (full_page) {
      const c = m.cssContentSize;
      clip = { x: 0, y: 0, width: c.width, height: Math.min(c.height, 16384) };
      note = 'full page';
    } else {
      clip = { x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight };
      note = 'viewport';
    }
    const dpr = m.visualViewport?.clientWidth && vv.clientWidth ? m.visualViewport.clientWidth / vv.clientWidth : 1;
    const cssScale = Math.min(1, max_width / clip.width);
    const params = {
      format,
      clip: { ...clip, scale: cssScale / (dpr || 1) },
      captureBeyondViewport: !!full_page || !!ref,
      optimizeForSpeed: true,
    };
    if (format !== 'png') params.quality = Math.max(1, Math.min(100, quality));
    await cs(tab.id, 'overlay', { visible: false }, 0, 1000).catch(() => {});
    let data;
    try {
      ({ data } = await cdp(tab.id, 'Page.captureScreenshot', params));
    } finally {
      cs(tab.id, 'overlay', { visible: true }, 0, 1000).catch(() => {});
    }
    const w = Math.round(clip.width * cssScale);
    const h = Math.round(clip.height * cssScale);
    const factor = (1 / cssScale).toFixed(3);
    let info = `${note}: ${w}x${h} px image. `;
    if (note === 'viewport') info += cssScale === 1 ? 'Image pixels = viewport CSS pixels (use them as x/y for click).' : `Viewport CSS px = image px × ${factor} (multiply before using as x/y).`;
    return { content: [{ type: 'image', data, mimeType: `image/${format}` }, { type: 'text', text: `${info}\n${await pageLine(tab.id)}` }] };
  },

  async get_text({ tabId, selector, ref, max_chars }) {
    const tab = await targetTab(tabId);
    await guardDialog(tab.id);
    let frameId = 0; let local;
    if (ref) ({ frameId, local } = parseRef(ref));
    const r = await cs(tab.id, 'getText', { selector, ref: local, max_chars }, frameId);
    return text(`page: ${r.title} — ${r.url} [tab ${tab.id}]\n\n${r.text}`);
  },

  async click(args) {
    const tab = await targetTab(args.tabId);
    await guardDialog(tab.id);
    const p = await point(tab, args);
    await showActivity(tab.id, { x: p.x, y: p.y, click: true });
    await mouseClick(tab.id, p.x, p.y, { button: args.button, count: args.click_count || 1, modifiers: modBits(args.modifiers) });
    const what = `${args.click_count === 2 ? 'double-clicked' : args.button === 'right' ? 'right-clicked' : 'clicked'} ${p.desc}${p.warning ? ` (warning: ${p.warning})` : ''}`;
    return finish(tab, what, args);
  },

  async hover(args) {
    const tab = await targetTab(args.tabId);
    await guardDialog(tab.id);
    const p = await point(tab, args);
    await showActivity(tab.id, { x: p.x, y: p.y });
    await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    return finish(tab, `hovering ${p.desc}`, args);
  },

  async drag(args) {
    const tab = await targetTab(args.tabId);
    await guardDialog(tab.id);
    const a = await point(tab, args, 'from_');
    const b = await point(tab, args, 'to_');
    const st = await attach(tab.id);
    st.drag = null;
    await cdp(tab.id, 'Input.setInterceptDrags', { enabled: true });
    try {
      await showActivity(tab.id, { x: a.x, y: a.y });
      await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x, y: a.y });
      await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', clickCount: 1 });
      const steps = 12;
      for (let i = 1; i <= steps; i++) {
        const x = a.x + ((b.x - a.x) * i) / steps;
        const y = a.y + ((b.y - a.y) * i) / steps;
        await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
        if (st.drag) break;
      }
      if (st.drag) {
        const data = st.drag;
        for (const type of ['dragEnter', 'dragOver', 'drop']) {
          await cdp(tab.id, 'Input.dispatchDragEvent', { type, x: b.x, y: b.y, data });
        }
      }
      showActivity(tab.id, { x: b.x, y: b.y });
      await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', clickCount: 1 });
    } finally {
      await cdp(tab.id, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
    }
    return finish(tab, `dragged ${a.desc} to ${b.desc}${st.drag ? ' (HTML drag and drop)' : ''}`, args);
  },

  async type(args) {
    const tab = await targetTab(args.tabId);
    await guardDialog(tab.id);
    let target = 'the focused element';
    if (args.ref) {
      const { frameId, local } = parseRef(args.ref);
      const p = await cs(tab.id, 'resolve', { ref: local, scroll: true }, frameId);
      showActivity(tab.id, { x: p.x, y: p.y });
      target = await cs(tab.id, 'prepareType', { ref: local, clear: !!args.clear }, frameId);
    }
    if (args.slowly) {
      for (const ch of args.text) {
        if (ch === '\n') { await pressCombo(tab.id, 'Enter'); continue; }
        await cdp(tab.id, 'Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch });
        await cdp(tab.id, 'Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
      }
    } else if (args.text) {
      await cdp(tab.id, 'Input.insertText', { text: args.text });
    }
    if (args.submit) await pressKeys(tab.id, 'Enter');
    return finish(tab, `typed ${args.text.length} characters into ${target}${args.submit ? ' and pressed Enter' : ''}`, args);
  },

  async fill_form(args) {
    const tab = await targetTab(args.tabId);
    await guardDialog(tab.id);
    const byFrame = new Map();
    for (const f of args.fields) {
      const { frameId, local } = parseRef(f.ref);
      if (!byFrame.has(frameId)) byFrame.set(frameId, []);
      byFrame.get(frameId).push({ ref: local, value: f.value });
    }
    const done = [];
    for (const [frameId, fields] of byFrame) done.push(...await cs(tab.id, 'fill', { fields }, frameId));
    showActivity(tab.id, {});
    if (args.submit && args.fields.length) {
      const last = parseRef(args.fields[args.fields.length - 1].ref);
      const ok = await cs(tab.id, 'submit', { ref: last.local }, last.frameId);
      done.push(ok ? 'form submitted' : 'no form found to submit');
    }
    return finish(tab, `filled:\n  ${done.join('\n  ')}`, args);
  },

  async press_key(args) {
    const tab = await targetTab(args.tabId);
    await pressKeys(tab.id, args.keys);
    return finish(tab, `pressed ${args.keys}`, args);
  },

  async scroll(args) {
    const tab = await targetTab(args.tabId);
    await guardDialog(tab.id);
    if (args.into_view) {
      const p = await point(tab, args);
      return finish(tab, `scrolled ${p.desc} into view`, args);
    }
    const vp = await cs(tab.id, 'viewport', {}, 0);
    let p = { x: vp.width / 2, y: vp.height / 2, desc: 'the page' };
    if (args.ref || typeof args.x === 'number') p = await point(tab, args);
    const dy = args.dy ?? (args.dx ? 0 : Math.round(vp.height * 0.85));
    const dx = args.dx ?? 0;
    await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: dx, deltaY: dy });
    await sleep(200);
    const after = await cs(tab.id, 'viewport', {}, 0);
    return finish(tab, `scrolled ${p.desc} by ${dx},${dy}; page now at y=${Math.round(after.scrollY)}`, args);
  },

  async upload_file(args) {
    const tab = await targetTab(args.tabId);
    await guardDialog(tab.id);
    if (!args.paths?.length) throw new Error('Give at least one path.');
    const { frameId, local } = parseRef(args.ref);
    const st = await attach(tab.id);
    const isInput = await cs(tab.id, 'isFileInput', { ref: local }, frameId);
    if (isInput) {
      const mark = Math.random().toString(36).slice(2);
      await cs(tab.id, 'markUpload', { ref: local, mark }, frameId);
      const expr = `document.querySelector('[data-clio-upload="${mark}"]')`;
      const contexts = [undefined, ...[...st.contexts.values()].filter((c) => c.auxData?.isDefault).map((c) => c.id)];
      let objectId = null;
      for (const contextId of contexts) {
        const r = await cdp(tab.id, 'Runtime.evaluate', { expression: expr, ...(contextId ? { contextId } : {}) }).catch(() => null);
        if (r?.result?.objectId) { objectId = r.result.objectId; break; }
      }
      if (!objectId) throw new Error('Could not reach that file input (it may be inside a cross-origin frame).');
      await cdp(tab.id, 'DOM.setFileInputFiles', { files: args.paths, objectId });
      await cdp(tab.id, 'Runtime.evaluate', { expression: `${expr}?.removeAttribute('data-clio-upload')` }).catch(() => {});
    } else {
      await cdp(tab.id, 'Page.setInterceptFileChooserDialog', { enabled: true });
      try {
        const opened = waitEvent(st, 'Page.fileChooserOpened', 6000);
        const p = await cs(tab.id, 'resolve', { ref: local, scroll: true }, frameId);
        await showActivity(tab.id, { x: p.x, y: p.y, click: true });
        await mouseClick(tab.id, p.x, p.y);
        const ev = await opened;
        if (!ev) throw new Error('Clicking it did not open a file chooser. Find the <input type=file> (snapshot mode "full") and use its ref.');
        await cdp(tab.id, 'DOM.setFileInputFiles', { files: args.paths, backendNodeId: ev.backendNodeId });
      } finally {
        await cdp(tab.id, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
      }
    }
    return finish(tab, `attached ${args.paths.length} file(s)`, args);
  },

  async wait_for(args) {
    const tab = await targetTab(args.tabId);
    const timeout = Math.min(args.timeout ?? 15, 120) * 1000;
    const start = Date.now();
    if (args.seconds) await sleep(Math.min(args.seconds, 120) * 1000);
    if (args.load) await waitLoad(tab.id, timeout);
    if (args.text || args.text_gone || args.selector) {
      let ok = false;
      while (Date.now() - start < timeout) {
        if (attached.get(tab.id)?.dialog) break;
        ok = await cs(tab.id, 'check', { text: args.text, text_gone: args.text_gone, selector: args.selector }, 0, 3000).catch(() => false);
        if (ok) break;
        await sleep(200);
      }
      if (!ok) throw new Error(`Timed out after ${Math.round((Date.now() - start) / 1000)}s waiting for ${args.text ? `"${args.text}"` : args.text_gone ? `"${args.text_gone}" to go away` : args.selector}.${dialogNote(tab.id)}`);
    }
    return finish(tab, `waited ${((Date.now() - start) / 1000).toFixed(1)}s`, args);
  },

  async handle_dialog({ tabId, accept, prompt_text }) {
    const tab = await targetTab(tabId);
    const st = attached.get(tab.id);
    if (!st?.dialog) throw new Error('No dialog is open in that tab.');
    const d = st.dialog;
    await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.handleJavaScriptDialog', { accept, ...(prompt_text != null ? { promptText: prompt_text } : {}) });
    st.dialog = null;
    return finish(tab, `${accept ? 'accepted' : 'dismissed'} ${d.type} "${d.message}"`, {});
  },

  async evaluate({ tabId, expression }) {
    const tab = await targetTab(tabId);
    await guardDialog(tab.id);
    const r = await untilDoneOrDialog(tab.id, cdp(tab.id, 'Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true, replMode: true, timeout: 30000,
    }));
    if (!r) return text(`The script opened a dialog.${dialogNote(tab.id)}`);
    if (r.exceptionDetails) {
      throw new Error(`Script error: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    }
    const v = r.result;
    let out = v.type === 'undefined' ? 'undefined' : v.value !== undefined ? JSON.stringify(v.value, null, 2) : v.description || v.type;
    if (out && out.length > 50000) out = out.slice(0, 50000) + '\n[cut at 50000 characters]';
    return text(out);
  },

  async console_logs({ tabId, level = 'all', limit = 100, clear }) {
    const tab = await targetTab(tabId);
    const fresh = !attached.has(tab.id);
    const st = await attach(tab.id);
    let list = st.console;
    if (level === 'error') list = list.filter((e) => e.level === 'error');
    if (level === 'warning') list = list.filter((e) => e.level === 'error' || e.level === 'warning' || e.level === 'warn');
    const lines = list.slice(-limit).map((e) => `[${e.level}] ${e.text}${e.where ? `  (${e.where})` : ''}`);
    if (clear) st.console = [];
    if (fresh) lines.unshift('(started listening now; reload the page to catch messages from its load)');
    return text(lines.join('\n') || 'No console messages.');
  },

  async network_requests({ tabId, filter, limit = 100, clear }) {
    const tab = await targetTab(tabId);
    const st = await attach(tab.id);
    if (!st.network) {
      st.network = new Map();
      await cdp(tab.id, 'Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 });
      return text('Recording network requests from now on. Reload or act on the page, then call again.');
    }
    let list = [...st.network.values()];
    if (filter) list = list.filter((r) => r.url.includes(filter));
    const lines = list.slice(-limit).map((r) => `${r.method} ${r.failed ? `FAILED(${r.failed})` : r.status ?? '…'} ${r.type || ''} ${r.url.length > 300 ? r.url.slice(0, 300) + '…' : r.url}`);
    if (clear) st.network.clear();
    return text(lines.join('\n') || 'No requests recorded yet.');
  },

  async downloads({ url, filename, limit = 20 }) {
    if (url) {
      const id = await chrome.downloads.download({ url, ...(filename ? { filename } : {}) });
      return text(`download ${id} started`);
    }
    const items = await chrome.downloads.search({ orderBy: ['-startTime'], limit });
    return text(items.map((d) => `[${d.id}] ${d.state}${d.error ? ` (${d.error})` : ''} ${d.filename || '(no file yet)'} — ${d.finalUrl || d.url}`).join('\n') || 'No downloads.');
  },

  async window({ action = 'list', windowId, width, height, url }) {
    if (action === 'new') {
      const w = await chrome.windows.create({ url: url ? normalizeUrl(url) : undefined, focused: true, ...(width ? { width } : {}), ...(height ? { height } : {}) });
      if (w.tabs?.[0]) setCurrent(w.tabs[0].id);
      return text(`opened window ${w.id}`);
    }
    if (action === 'list') {
      const wins = await chrome.windows.getAll({ populate: true });
      return text(wins.map((w) => `window ${w.id}: ${w.state} ${w.width}x${w.height} at ${w.left},${w.top}${w.focused ? ' (focused)' : ''}, ${w.tabs.length} tabs`).join('\n'));
    }
    const id = windowId ?? (await targetTab()).windowId;
    const upd = action === 'resize' ? { state: 'normal', ...(width ? { width } : {}), ...(height ? { height } : {}) }
      : action === 'maximize' ? { state: 'maximized' } : action === 'minimize' ? { state: 'minimized' } : { focused: true };
    const w = await chrome.windows.update(id, upd);
    return text(`window ${w.id}: ${w.state} ${w.width}x${w.height}`);
  },

  async batch({ actions, continue_on_error, snapshot }) {
    const out = [];
    let lastTab = null;
    for (const [i, a] of actions.entries()) {
      if (a.tool === 'batch') throw new Error('batch cannot contain batch.');
      if (!tools[a.tool]) { out.push(`${i + 1}. ${a.tool}: unknown tool`); if (!continue_on_error) break; continue; }
      try {
        const r = await tools[a.tool]({ ...(a.args || {}), snapshot: false });
        const t = r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
        out.push(`${i + 1}. ${a.tool}: ${t.split('\n')[0]}`);
        lastTab = a.args?.tabId ?? lastTab;
      } catch (e) {
        out.push(`${i + 1}. ${a.tool}: ERROR ${e.message}`);
        if (!continue_on_error) break;
      }
    }
    const tab = await targetTab(lastTab ?? undefined);
    return finish(tab, out.join('\n'), { snapshot });
  },
};

async function runTool(name, args) {
  const fn = tools[name];
  if (!fn) throw new Error(`Unknown tool: ${name}`);
  return fn(args);
}
