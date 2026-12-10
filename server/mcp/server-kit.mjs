import readline from "node:readline";

export function startMcpServer({ name, version, tools, callTool }) {
  const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);
  const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message, data) => send({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  lines.on("line", async (line) => {
    if (!line.trim()) return;
    let request;
    try { request = JSON.parse(line); } catch { return; }
    if (!request.id) return;
    try {
      if (request.method === "initialize") {
        reply(request.id, {
          protocolVersion: request.params?.protocolVersion || "2024-11-05",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name, version }
        });
        return;
      }
      if (request.method === "ping") { reply(request.id, {}); return; }
      if (request.method === "tools/list") { reply(request.id, { tools }); return; }
      if (request.method === "tools/call") {
        const tool = tools.find((item) => item.name === request.params?.name);
        if (!tool) { fail(request.id, -32602, `Unknown tool: ${request.params?.name || ""}`); return; }
        try {
          const data = await callTool(tool.name, request.params?.arguments || {});
          reply(request.id, {
            content: [{ type: "text", text: JSON.stringify(data) }],
            structuredContent: data,
            isError: false
          });
        } catch (error) {
          reply(request.id, {
            content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
            isError: true
          });
        }
        return;
      }
      fail(request.id, -32601, `Method not found: ${request.method}`);
    } catch (error) {
      fail(request.id, -32603, error instanceof Error ? error.message : String(error));
    }
  });
}
