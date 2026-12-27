import type { Config } from '../config.js';
import type { Database } from './database.js';
import { PostgresDatabase } from './postgres.js';
import { SqliteDatabase } from './sqlite.js';

export function createDatabase(config: Config): Database {
  if (config.databaseUrl) {
    return new PostgresDatabase(config.databaseUrl);
  }
  return new SqliteDatabase(config.sqlitePath);
}

export type { Database, DbClient, QueryResult } from './database.js';
