// MCP server over stdio (newline-delimited JSON-RPC 2.0). No dependencies.
import { TOOLS, TOOL_NAMES } from './tools.js';
import { BridgeClient } from './client.js';
import { lineReader, VERSION } from './common.js';

const KNOWN_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28'];
const LATEST = '2025-11-25';

const INSTRUCTIONS = `Controls the user's real Chrome/Chromium through the Clio extension.
Work loop: tabs_list or tab_open -> snapshot (gives refs like e12) -> click/type/fill_form by ref -> pass snapshot:true on actions to see the result in the same call.
Prefer snapshot over screenshot (cheaper, exact refs); use screenshot for visual checks or canvas-only pages, then click by x/y.
Use batch to chain several steps in one call. The user's tabs are theirs: don't close tabs you didn't open unless asked.`;

export function runMcp() {
  const bridge = new BridgeClient();
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  const toolList = TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.readOnly ? { readOnlyHint: true } : { readOnlyHint: false, destructiveHint: t.name === 'tab_close' },
  }));

  async function handle(msg) {
    const { id, method, params } = msg;
    if (id === undefined || id === null) return; // notification
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion;
        return reply(id, {
          protocolVersion: KNOWN_VERSIONS.includes(asked) ? asked : LATEST,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'clio-browser', title: 'Clio Browser', version: VERSION },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping': return reply(id, {});
      case 'tools/list': return reply(id, { tools: toolList });
      case 'tools/call': {
        const name = params?.name;
        if (!TOOL_NAMES.has(name)) return fail(id, -32602, `Unknown tool: ${name}`);
        try {
          const result = await bridge.call(name, params.arguments || {});
          return reply(id, { content: result?.content || [{ type: 'text', text: 'ok' }] });
        } catch (e) {
          return reply(id, { content: [{ type: 'text', text: String(e.message || e) }], isError: true });
        }
      }
      case 'resources/list': return reply(id, { resources: [] });
      case 'prompts/list': return reply(id, { prompts: [] });
      default: return fail(id, -32601, `Method not found: ${method}`);
    }
  }

  lineReader(process.stdin, (msg) => {
    if (Array.isArray(msg)) msg.forEach((m) => handle(m));
    else handle(msg);
  });
  process.stdin.on('end', () => process.exit(0));
}
