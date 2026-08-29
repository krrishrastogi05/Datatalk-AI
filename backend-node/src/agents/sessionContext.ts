/**
 * Session-derived context helpers shared across agents and the orchestrator.
 */
import { Session, ColumnSchema, ParsedRow, AgentResult } from '../types';

/** Flattened schema across all tables, with each column tagged by its table. */
export function getCombinedSchema(session: Session): ColumnSchema[] {
  return Object.entries(session.tables ?? {}).flatMap(([table, meta]) =>
    meta.schema.map((c) => ({ ...c, table })),
  );
}

export function getPrimaryRows(session: Session): ParsedRow[] {
  const first = Object.values(session.tables ?? {})[0];
  return first?.rows ?? [];
}

export function getTotalRows(session: Session): number {
  return Object.values(session.tables ?? {}).reduce((s, t) => s + t.rows.length, 0);
}

/** Render the last N messages as a plain-text transcript for LLM context. */
export function buildConversationHistory(session: Session, limit = 6): string | null {
  const rawHistory = (session.messages ?? []).slice(-limit);
  if (!rawHistory.length) return null;
  const lines = rawHistory
    .map((m) => {
      const role = m.role === 'user' ? 'User' : 'Assistant';
      const content = (m.content || m.answer || '').slice(0, 400);
      return content ? `${role}: ${content}` : null;
    })
    .filter(Boolean) as string[];
  return lines.length ? lines.join('\n') : null;
}

/** Factory for a blank AgentResult — shared across orchestrator and sub-agents.
 *  Ensures every branch produces the same shape (including matplotlib_images). */
export function createEmptyResult(agent_used: string, overrides: Partial<AgentResult> = {}): AgentResult {
  return {
    agent_used, sql_query: null, python_code: null, chart: null,
    matplotlib_image: null, matplotlib_images: [], data: [],
    columns_used: [], row_count: 0, total_rows: 0,
    ...overrides,
  };
}

/** Strip markdown code fences that LLMs wrap around generated code/SQL. */
export function stripCodeFences(text: string): string {
  return text.trim().replace(/^```\w*\n?/, '').replace(/\n?```$/, '').trim();
}
