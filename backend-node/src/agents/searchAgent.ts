/**
 * Search Agent — builds queries and reasons over web results; the actual
 * DuckDuckGo execution lives in tools/searchTool.ts.
 */
import { getTool } from '../tools/registry';
import { DdgResult, duckDuckGoNews } from '../tools/searchTool';
import '../tools/searchTool';
import { WebResult } from '../types';

export async function runSearchAgent(opts: {
  query: string;
  max_results?: number;
  time_filter?: string;
}): Promise<{ search_query: string; results: WebResult[]; count: number; error?: string }> {
  const { query, max_results = 5 } = opts;
  try {
    const search = getTool<{ query: string; max_results?: number }, DdgResult[]>('search');
    const raw = await search.run({ query, max_results });
    const results: WebResult[] = raw.map((r) => ({
      title: String(r.title ?? ''),
      snippet: String(r.description ?? ''),
      url: String(r.url ?? ''),
    }));
    return { search_query: query, results, count: results.length };
  } catch (e: any) {
    return { search_query: query, results: [], count: 0, error: String(e) };
  }
}

export { duckDuckGoNews };

export function buildSearchQuery(question: string, context: string = ''): string {
  const bankingKeywords = ['bank', 'finance', 'market', 'economy', 'trading', 'investment'];
  const hasContext = bankingKeywords.some((kw) => question.toLowerCase().includes(kw));
  if (!hasContext && context) return `${question} ${context} banking finance trends`;
  if (!hasContext) return `${question} banking industry trends`;
  return question;
}
