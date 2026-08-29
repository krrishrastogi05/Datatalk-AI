/**
 * Runtime session state: the live DuckDB connection + loaded tables + semantic
 * layer for a session, kept in memory while the process is up. Persistent
 * facts (who owns the session, which dataset backs it) live in Mongo; the
 * actual dataset bytes live in R2. On a cold session (e.g. after a restart),
 * `getRuntimeSession` rehydrates this in-memory state from those two stores.
 */
import os from 'os';
import path from 'path';
import fs from 'fs';
import Papa from 'papaparse';
import { Session, TableMeta } from '../types';
import { DatabaseManager } from '../core/database';
import { SemanticLayerManager } from '../core/semanticLayer';
import { extractSchema, assessDataQuality, suggestMetrics, detectAnomalies } from '../core/schema';
import { getSession as getSessionDoc } from '../db/models/sessionModel';
import { getObjectBuffer } from '../storage/r2';

/** In-memory cache of hydrated sessions. Also used directly (sync) by routes
 * that only ever touch sessions already hydrated in this process. */
export const sessions = new Map<string, Session>();

export function registerRuntimeSession(sessionId: string, session: Session): void {
  sessions.set(sessionId, session);
}

export function evictRuntimeSession(sessionId: string): void {
  const session = sessions.get(sessionId);
  session?.db?.close();
  sessions.delete(sessionId);
}

/** Returns the in-memory session if hydrated, else rehydrates it from
 * Mongo + R2 (downloads the stored CSV and rebuilds DuckDB). Returns null if
 * no persisted session exists for this id. */
export async function getRuntimeSession(sessionId: string): Promise<Session | null> {
  const cached = sessions.get(sessionId);
  if (cached) return cached;

  const doc = await getSessionDoc(sessionId);
  if (!doc) return null;

  const csvBuffer = await getObjectBuffer(doc.datasetKey);
  const tmpCsv = path.join(os.tmpdir(), `datatalk_hydrate_${sessionId}_${Date.now()}.csv`);
  fs.writeFileSync(tmpCsv, csvBuffer);

  const db = new DatabaseManager(sessionId);
  const tableName = doc.tableNames[0] ?? 'data';
  await db.loadFromCsv(tmpCsv, tableName);
  fs.unlinkSync(tmpCsv);

  const parsed = Papa.parse(csvBuffer.toString('utf-8'), { header: true, dynamicTyping: true, skipEmptyLines: true });
  const rows = parsed.data as Session['dfPreprocessed'];
  const cleanedRows = (rows ?? []) as NonNullable<Session['dfPreprocessed']>;

  const tables: Record<string, TableMeta> = {
    [tableName]: {
      rows: cleanedRows,
      schema: extractSchema(cleanedRows),
      data_quality: assessDataQuality(cleanedRows),
      anomalies: detectAnomalies(cleanedRows),
      filename: doc.filename,
    },
  };

  const semantic = new SemanticLayerManager();
  for (const s of suggestMetrics(cleanedRows)) semantic.addMetric(s.name, s.expression, s.description);

  const session: Session = {
    db, tables, semanticLayer: semantic, filename: doc.filename, messages: [], cache: {},
  };
  sessions.set(sessionId, session);
  return session;
}
