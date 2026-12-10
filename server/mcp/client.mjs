import { spawn } from "node:child_process";

function parseMcpPayload(text, id) {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("MCP server returned an empty response.");
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  const events = trimmed.split(/\r?\n\r?\n/);
  for (const event of events) {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("");
    if (!data) continue;
    const parsed = JSON.parse(data);
    if (parsed.id === id) return parsed;
  }
  throw new Error("No matching JSON-RPC response was found in the MCP stream.");
}

export class StdioMcpClient {
  constructor(definition, options) {
    this.definition = definition;
    this.cwd = options.cwd;
    this.process = null;
    this.pending = new Map();
    this.sequence = 0;
    this.buffer = "";
    this.tools = [];
    this.lastError = "";
    this.connected = false;
    this.connecting = null;
  }

  async connect() {
    if (this.connected) return;
    if (!this.connecting) {
      this.connecting = this.#connect().catch((error) => { this.close(error); throw error; }).finally(() => { this.connecting = null; });
    }
    return this.connecting;
  }

  async #connect() {
    this.buffer = "";
    this.lastError = "";
    this.process = spawn(this.definition.command, this.definition.args || [], {
      cwd: this.cwd,
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/TOKEN|SECRET|API_KEY|SESSION_ENCRYPTION/i.test(key))), ...(this.definition.env || {}) },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });
    this.process.stdout.setEncoding("utf8");
    this.process.stdout.on("data", (chunk) => this.#consume(chunk));
    this.process.stderr.setEncoding("utf8");
    this.process.stderr.on("data", (chunk) => { this.lastError = `${this.lastError}${chunk}`.slice(-4000); });
    const child = this.process;
    const fail = (error) => { if (this.process === child) this.close(error); };
    child.on("error", (error) => fail(new Error(`Cannot start MCP server ${this.definition.id}: ${error.message}`)));
    child.stdin.on("error", fail);
    child.on("exit", (code) => fail(new Error(`MCP server ${this.definition.id} exited with code ${code}. ${this.lastError}`.trim())));
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "impactlens", version: "2.0.0" }
    });
    this.notify("notifications/initialized", {});
    this.tools = (await this.request("tools/list", {})).tools || [];
    this.connected = true;
  }

  #consume(chunk) {
    this.buffer += chunk;
    let newline;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(message.error.message || "MCP request failed."));
        else entry.resolve(message.result);
      }
    }
  }

  request(method, params, timeoutMs = 30000) {
    if (!this.process?.stdin?.writable) return Promise.reject(new Error(`MCP server ${this.definition.id} is not connected.`));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out: ${this.definition.id}/${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method, params) {
    if (this.process?.stdin?.writable) this.process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async listTools() { await this.connect(); return this.tools; }
  async callTool(name, args) {
    await this.connect();
    const result = await this.request("tools/call", { name, arguments: args }, 60000);
    if (result?.isError) throw new Error(result.content?.map((item) => item.text).join("\n") || `MCP tool ${name} failed.`);
    if (result?.structuredContent !== undefined) return result.structuredContent;
    const text = result?.content?.find((item) => item.type === "text")?.text;
    if (!text) return result;
    try { return JSON.parse(text); } catch { return { text }; }
  }

  close(error = new Error(`MCP server ${this.definition.id} connection closed.`)) {
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    this.pending.clear();
    this.connected = false;
    if (this.process && !this.process.killed) this.process.kill();
    this.process = null;
  }
}

export class HttpMcpClient {
  constructor(definition) {
    this.definition = definition;
    this.sequence = 0;
    this.sessionId = "";
    this.tools = [];
    this.connected = false;
  }

  async #send(method, params, notification = false) {
    const id = notification ? undefined : ++this.sequence;
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(this.definition.headers || {})
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    const response = await fetch(this.definition.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", ...(id ? { id } : {}), method, params }),
      signal: AbortSignal.timeout(60000)
    });
    if (!response.ok) throw new Error(`MCP HTTP ${response.status}: ${await response.text()}`);
    const returnedSession = response.headers.get("mcp-session-id");
    if (returnedSession) this.sessionId = returnedSession;
    if (notification || response.status === 202) return {};
    const payload = parseMcpPayload(await response.text(), id);
    if (payload.error) throw new Error(payload.error.message || "Remote MCP request failed.");
    return payload.result;
  }

  async connect() {
    if (this.connected) return;
    await this.#send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "impactlens", version: "2.0.0" } });
    await this.#send("notifications/initialized", {}, true);
    this.tools = (await this.#send("tools/list", {})).tools || [];
    this.connected = true;
  }

  async listTools() { await this.connect(); return this.tools; }
  async callTool(name, args) {
    await this.connect();
    const result = await this.#send("tools/call", { name, arguments: args });
    if (result?.isError) throw new Error(result.content?.map((item) => item.text).join("\n") || `MCP tool ${name} failed.`);
    if (result?.structuredContent !== undefined) return result.structuredContent;
    const text = result?.content?.find((item) => item.type === "text")?.text;
    try { return JSON.parse(text); } catch { return { text: text || "" }; }
  }

  close() { this.connected = false; }
}
