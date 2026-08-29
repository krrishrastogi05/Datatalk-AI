import { DatabaseManager } from '../core/database';
import { ParsedRow } from '../types';
import { register } from './registry';
import { Tool } from './types';

export interface SqlToolInput {
  db: DatabaseManager;
  sql: string;
}

export interface SqlToolOutput {
  success: boolean;
  data: ParsedRow[];
  columns: string[];
  row_count: number;
  error?: string;
}

export const sqlTool: Tool<SqlToolInput, SqlToolOutput> = {
  name: 'sql',
  description: 'Executes a SQL query against the session DuckDB database.',
  run: ({ db, sql }) => db.executeQuery(sql),
};

register(sqlTool);
