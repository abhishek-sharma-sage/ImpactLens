import fs from "node:fs/promises";
import { expandEnvironment, PROJECT_ROOT } from "../config.mjs";
import { HttpMcpClient, StdioMcpClient } from "./client.mjs";

export class McpManager {
  constructor(configPath) {
    this.configPath = configPath;
    this.definitions = [];
    this.clients = new Map();
  }

  async load() {
    const parsed = JSON.parse(await fs.readFile(this.configPath, "utf8"));
    this.definitions = (parsed.servers || []).map((server) => expandEnvironment(server));
  }

  getDefinition(id) {
    const definition = this.definitions.find((server) => server.id === id);
    if (!definition) throw new Error(`Unknown MCP server: ${id}`);
    return definition;
  }

  getDefinitions() {
    return [...this.definitions];
  }

  async getClient(id) {
    if (!this.definitions.length) await this.load();
    if (!this.clients.has(id)) {
      const definition = this.getDefinition(id);
      const client = definition.transport === "streamable-http" || definition.transport === "http"
        ? new HttpMcpClient(definition)
        : new StdioMcpClient(definition, { cwd: PROJECT_ROOT });
      this.clients.set(id, client);
    }
    return this.clients.get(id);
  }

  async call(id, tool, args) {
    const client = await this.getClient(id);
    return client.callTool(tool, args);
  }

  async status() {
    if (!this.definitions.length) await this.load();
    return Promise.all(this.definitions.map(async (definition) => {
      try {
        const client = await this.getClient(definition.id);
        const tools = await client.listTools();
        return { ...definition, env: undefined, headers: undefined, status: "connected", tools: tools.map(({ name, description }) => ({ name, description })) };
      } catch (error) {
        return { ...definition, env: undefined, headers: undefined, status: "error", error: error instanceof Error ? error.message : String(error), tools: [] };
      }
    }));
  }

  async reload() {
    this.close();
    this.definitions = [];
    await this.load();
    return this.status();
  }

  close() {
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
  }
}
