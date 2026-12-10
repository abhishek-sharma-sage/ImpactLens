import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "../config.mjs";

let database;
export function db() {
  if (database) return database;
  fs.mkdirSync(config.stateDir, { recursive: true });
  database = new DatabaseSync(path.join(config.stateDir, "impactlens.sqlite"));
  database.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, payload TEXT NOT NULL, updated TEXT NOT NULL);
  `);
  return database;
}

export function closeDatabase() {
  database?.close();
  database = undefined;
}
