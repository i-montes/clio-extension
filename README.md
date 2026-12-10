# clio-extension

Let an AI agent see and use your **real** Chrome or Chromium: your tabs and sessions, not a headless copy.
It can read pages, click with real mouse events, type, fill forms, upload files, drag, scroll, handle dialogs, take screenshots, and read the console and network.

It ships as an MCP server and a CLI. It was built for Clio, but any MCP client works.

```
agent ──MCP/CLI──▶ Unix socket ──▶ native host ──native messaging──▶ extension ──▶ your tabs
```

- **No open ports.** The bridge is a Unix socket only your user can open, and the native host is started by the browser itself.
- **Fast.** On real sites a snapshot takes 10–70 ms, a screenshot 50–120 ms, and page text under 10 ms.
- **Precise.** Snapshots are compact accessibility-style outlines with refs (`e12`, `f3.e7` inside frames). They cover iframes (cross-origin too) and open shadow DOM.
- **Real input.** Clicks, keys and drags go through the DevTools protocol, so pages see trusted events (`isTrusted`, user activation, HTML drag and drop).
- **Visible and stoppable.** While the agent acts, a tab shows a cursor, a border and a **Stop** button. The toolbar popup pauses or resumes it.

## Install

```bash
git clone https://github.com/i-montes/clio-extension && cd clio-extension
node bin/clio-browser.js install     # registers the native host for Chrome, Chromium, Brave, Edge, Vivaldi
```

Then open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the `extension/` folder.
The extension id is always `jcdcbcoblcnodogonfbamkimgfljehop`.

Check it:

```bash
node bin/clio-browser.js status      # connected (host 0.1.0, pid …)
```

Optional: start the browser with `--silent-debugger-extension-api` to hide the "started debugging this browser" bar.

## Use it from an MCP client

```json
{ "mcpServers": { "browser": { "command": "node", "args": ["/path/to/clio-extension/bin/clio-browser.js", "mcp"] } } }
```

## Use it from the shell

```bash
clio-browser tabs_list
clio-browser tab_open url=example.com snapshot=true
clio-browser click ref=e12
clio-browser fill_form '{"fields":[{"ref":"e3","value":"Ana"},{"ref":"e5","value":true}],"submit":true}'
clio-browser screenshot --out /tmp/page.jpg
clio-browser tools            # every tool; `clio-browser tools click` for its arguments
```

## Tools

| Tool | What it does |
| --- | --- |
| `tabs_list`, `tab_open`, `tab_select`, `tab_close`, `navigate` | Tabs and navigation (back, forward, reload). Tabs the agent opens go into a "Clio" tab group. |
| `snapshot` | Outline with refs; filters: `query`, `selector`, `viewport_only`, `mode: full` |
| `screenshot` | Viewport, full page or one element; jpeg/png/webp, downscaled |
| `get_text` | Readable page text as light Markdown (headings, links, lists, tables) |
| `click`, `hover`, `drag` | Real mouse, by ref or x/y; double and right click, modifiers |
| `type`, `press_key` | Text insertion or key by key; shortcuts like `Control+a`, `Shift+Tab` |
| `fill_form` | Text, selects (value or label), checkboxes, radios, contenteditable — in one call |
| `upload_file` | File inputs, or buttons that open a file chooser |
| `scroll`, `wait_for` | Wheel scrolling, scroll into view; wait for text, selector, load or time |
| `handle_dialog` | alert / confirm / prompt / beforeunload |
| `evaluate` | Run JavaScript in the page |
| `console_logs`, `network_requests` | What the page logged and requested |
| `downloads`, `window` | Downloads; list, resize, focus and open windows |
| `batch` | Several steps in one call |

Every action accepts `snapshot: true` to return the new state of the page in the same call.

## Test

```bash
npm test     # starts a throwaway headless Chrome with the extension and drives every tool
```

## Security

The extension can do anything you can do in your browser. The native host only accepts this extension's id, and the socket lives in `~/.local/state/dev.clio.browser/` with mode `0600`. Pause it from the popup or the Stop button whenever you want.

## License

MIT
