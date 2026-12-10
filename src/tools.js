// Tool catalog shared by the MCP server and the CLI.
// The extension implements every tool listed here (see extension/background.js).

const tabId = { type: 'integer', description: 'Target tab. Defaults to the tab Clio last used, or the active tab.' };
const ref = { type: 'string', description: 'Element ref from a snapshot, e.g. "e12" or "f3.e7" (inside a frame).' };
const snapshotAfter = { type: 'boolean', description: 'Return a fresh interactive snapshot after the action (saves a round trip).' };
const xy = {
  x: { type: 'number', description: 'Viewport X in CSS pixels (use instead of ref).' },
  y: { type: 'number', description: 'Viewport Y in CSS pixels (use instead of ref).' },
};

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

export const TOOLS = [
  // ---- tabs & navigation
  {
    name: 'tabs_list',
    readOnly: true,
    description: 'List open tabs in every window (id, window, active, title, url). The tab Clio is working on is marked.',
    inputSchema: obj({ query: { type: 'string', description: 'Only tabs whose title or url contains this text.' } }),
  },
  {
    name: 'tab_open',
    description: 'Open a new tab and make it the working tab. Waits for the page to load.',
    inputSchema: obj({
      url: { type: 'string', description: 'Address to open (default: blank page).' },
      background: { type: 'boolean', description: 'Open without switching the user\'s view to it.' },
      group: { type: 'boolean', description: 'Put the tab in the "Clio" tab group (default true).' },
      snapshot: snapshotAfter,
    }),
  },
  {
    name: 'tab_select',
    description: 'Make a tab the working tab and bring it to front in its window.',
    inputSchema: obj({ tabId: { type: 'integer' }, focus_window: { type: 'boolean', description: 'Also focus its window.' }, snapshot: snapshotAfter }, ['tabId']),
  },
  {
    name: 'tab_close',
    description: 'Close one or more tabs.',
    inputSchema: obj({ tabIds: { type: 'array', items: { type: 'integer' }, description: 'Tabs to close (default: the working tab).' } }),
  },
  {
    name: 'navigate',
    description: 'Go to an address, or back/forward/reload, in a tab. Waits for the load.',
    inputSchema: obj({
      tabId,
      url: { type: 'string', description: 'Address, or one of: back, forward, reload.' },
      snapshot: snapshotAfter,
    }, ['url']),
  },

  // ---- reading
  {
    name: 'snapshot',
    readOnly: true,
    description: 'Compact accessibility-style outline of the page with refs for every interactive element. The fastest way to see and act on a page. Covers iframes and open shadow DOM.',
    inputSchema: obj({
      tabId,
      mode: { type: 'string', enum: ['interactive', 'full'], description: 'interactive (default): controls, links and headings. full: also the text.' },
      query: { type: 'string', description: 'Only elements whose name, text or value contains this.' },
      selector: { type: 'string', description: 'CSS selector of the root to outline.' },
      viewport_only: { type: 'boolean', description: 'Only elements currently on screen.' },
      max_chars: { type: 'integer', description: 'Cut the output at this size (default 24000).' },
    }),
  },
  {
    name: 'screenshot',
    readOnly: true,
    description: 'Screenshot of the viewport, the whole page or one element. Image coordinates map to viewport CSS pixels by the scale reported.',
    inputSchema: obj({
      tabId,
      ref: { type: 'string', description: 'Only this element.' },
      full_page: { type: 'boolean' },
      format: { type: 'string', enum: ['jpeg', 'png', 'webp'], description: 'Default jpeg.' },
      quality: { type: 'integer', description: 'jpeg/webp quality 1-100 (default 70).' },
      max_width: { type: 'integer', description: 'Downscale to this width (default 1280).' },
    }),
  },
  {
    name: 'get_text',
    readOnly: true,
    description: 'Readable text of the page (or of a selector/ref) as light Markdown: headings, links, lists, tables.',
    inputSchema: obj({ tabId, selector: { type: 'string' }, ref: { type: 'string' }, max_chars: { type: 'integer', description: 'Default 40000.' } }),
  },

  // ---- acting
  {
    name: 'click',
    description: 'Click an element (by ref) or a point with real mouse events. Scrolls it into view first.',
    inputSchema: obj({
      tabId, ref, ...xy,
      button: { type: 'string', enum: ['left', 'right', 'middle'] },
      click_count: { type: 'integer', description: '2 for double click.' },
      modifiers: { type: 'array', items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] } },
      snapshot: snapshotAfter,
    }),
  },
  {
    name: 'hover',
    description: 'Move the mouse over an element or point.',
    inputSchema: obj({ tabId, ref, ...xy, snapshot: snapshotAfter }),
  },
  {
    name: 'drag',
    description: 'Drag with the mouse from one element/point to another.',
    inputSchema: obj({
      tabId,
      from_ref: { type: 'string' }, from_x: { type: 'number' }, from_y: { type: 'number' },
      to_ref: { type: 'string' }, to_x: { type: 'number' }, to_y: { type: 'number' },
      snapshot: snapshotAfter,
    }),
  },
  {
    name: 'type',
    description: 'Type text. With ref, focuses that field first (and clears it if clear=true); without ref, types where the focus is.',
    inputSchema: obj({
      tabId, ref,
      text: { type: 'string' },
      clear: { type: 'boolean', description: 'Empty the field first.' },
      submit: { type: 'boolean', description: 'Press Enter afterwards.' },
      slowly: { type: 'boolean', description: 'One key event per character (for fields that react to each key).' },
      snapshot: snapshotAfter,
    }, ['text']),
  },
  {
    name: 'fill_form',
    description: 'Set several fields at once: text inputs, textareas, selects (by value or label), checkboxes/radios (true/false), contenteditable.',
    inputSchema: obj({
      tabId,
      fields: {
        type: 'array',
        items: obj({ ref: { type: 'string' }, value: { description: 'String, boolean or array of strings (multi-select).' } }, ['ref', 'value']),
      },
      submit: { type: 'boolean', description: 'Submit the form of the last field afterwards.' },
      snapshot: snapshotAfter,
    }, ['fields']),
  },
  {
    name: 'press_key',
    description: 'Press keys or shortcuts, space separated: "Enter", "Control+a", "Shift+Tab Tab Enter", "ArrowDown".',
    inputSchema: obj({ tabId, keys: { type: 'string' }, snapshot: snapshotAfter }, ['keys']),
  },
  {
    name: 'scroll',
    description: 'Scroll the page, or the scrollable area under an element/point, by a delta in pixels; or scroll an element into view.',
    inputSchema: obj({
      tabId, ref, ...xy,
      dx: { type: 'number' }, dy: { type: 'number', description: 'Positive scrolls down (default: one screen).' },
      into_view: { type: 'boolean', description: 'Just bring ref into view.' },
      snapshot: snapshotAfter,
    }),
  },
  {
    name: 'upload_file',
    description: 'Attach local files to a file input, or to a button that opens a file chooser.',
    inputSchema: obj({ tabId, ref, paths: { type: 'array', items: { type: 'string' }, description: 'Absolute file paths.' }, snapshot: snapshotAfter }, ['ref', 'paths']),
  },
  {
    name: 'wait_for',
    description: 'Wait until text appears or disappears, a selector shows up, the page finishes loading, or some seconds pass.',
    inputSchema: obj({
      tabId,
      text: { type: 'string' }, text_gone: { type: 'string' }, selector: { type: 'string' },
      load: { type: 'boolean', description: 'Wait for the page load to finish.' },
      seconds: { type: 'number', description: 'Just wait this long.' },
      timeout: { type: 'number', description: 'Seconds (default 15, max 120).' },
      snapshot: snapshotAfter,
    }),
  },
  {
    name: 'handle_dialog',
    description: 'Accept or dismiss an open alert/confirm/prompt/beforeunload dialog.',
    inputSchema: obj({ tabId, accept: { type: 'boolean' }, prompt_text: { type: 'string' } }, ['accept']),
  },
  {
    name: 'evaluate',
    description: 'Run JavaScript in the page (main world) and return the JSON result. Promises are awaited.',
    inputSchema: obj({ tabId, expression: { type: 'string' } }, ['expression']),
  },

  // ---- inspection
  {
    name: 'console_logs',
    readOnly: true,
    description: 'Console messages and uncaught errors of a tab since Clio attached to it.',
    inputSchema: obj({ tabId, level: { type: 'string', enum: ['all', 'error', 'warning'] }, limit: { type: 'integer' }, clear: { type: 'boolean' } }),
  },
  {
    name: 'network_requests',
    readOnly: true,
    description: 'Network requests of a tab (recording starts on the first call). Method, status, type, url.',
    inputSchema: obj({ tabId, filter: { type: 'string', description: 'Only urls containing this.' }, limit: { type: 'integer' }, clear: { type: 'boolean' } }),
  },

  // ---- browser
  {
    name: 'downloads',
    description: 'List recent downloads, or download an address.',
    inputSchema: obj({ url: { type: 'string', description: 'Download this instead of listing.' }, filename: { type: 'string' }, limit: { type: 'integer' } }),
  },
  {
    name: 'window',
    description: 'List windows, or resize/maximize/minimize/focus one, or open a new one.',
    inputSchema: obj({
      action: { type: 'string', enum: ['list', 'resize', 'maximize', 'minimize', 'focus', 'new'] },
      windowId: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' }, url: { type: 'string' },
    }),
  },
  {
    name: 'batch',
    description: 'Run several tools in order in one call, e.g. fill, click, wait. Stops at the first error unless continue_on_error.',
    inputSchema: obj({
      actions: { type: 'array', items: obj({ tool: { type: 'string' }, args: { type: 'object' } }, ['tool']) },
      continue_on_error: { type: 'boolean' },
      snapshot: snapshotAfter,
    }, ['actions']),
  },
];

export const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));
