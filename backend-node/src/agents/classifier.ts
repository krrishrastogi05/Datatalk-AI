/**
 * Classifier — decides which primary agent a question should route to.
 */
import { gemini } from '../llm/gemini';
import { ColumnSchema } from '../types';

/**
 * Keywords that MUST route to statistical_analysis regardless of LLM output.
 * The classify prompt below tells the LLM the same rules, but LLMs occasionally
 * ignore them — so the orchestrator enforces this list deterministically as a
 * safety net. Keep both in sync when adding new keywords.
 */
export const STATISTICAL_KEYWORDS = [
  'correlation', 'heatmap', 'distribution', 'histogram', 'box plot', 'boxplot',
  'violin', 'scatter', 'regression', 'pairplot', 'pair plot', 'outlier',
  'cluster', 'clustering', 'statistical', 'statistics', 'matplotlib', 'seaborn',
  'std', 'variance', 'skew', 'kurtosis', 'covariance',
];

const CLASSIFY_SYSTEM_PROMPT = `You are a routing agent for a data analysis platform. Classify the user question into exactly one category.

Categories:
- "sql_query": Simple data retrieval — totals, counts, averages, filters, grouping, rankings, top/bottom N.
- "visualization": Bar charts, line charts, pie charts, area charts of aggregated data.
- "statistical_analysis": Anything requiring Python/matplotlib — correlations, heatmaps, distributions, histograms, box plots, scatter plots with regression, pairplots, outlier detection, clustering, statistical tests, pivot tables.
- "web_search": Questions about external news, trends, events, or industry context NOT in the data.
- "general": Greetings or meta-questions about the dataset or tool.

IMPORTANT routing rules:
- "correlation", "heatmap", "correlation matrix" → ALWAYS "statistical_analysis"
- "distribution", "histogram", "box plot", "violin plot" → ALWAYS "statistical_analysis"
- "scatter plot", "regression", "trend line", "pairplot" → ALWAYS "statistical_analysis"
- Simple "bar chart of X by Y", "line chart over time", "pie chart of categories" → "visualization"
- "total", "count", "average", "sum", "group by", "top N" → "sql_query"

Schema: {schema}
Semantic Layer: {semantic_layer}

Respond with ONLY a JSON object:
{"category": "...", "needs_web_context": true/false, "search_query": "..." or null, "reasoning": "one sentence"}`;

export async function classifyQuestion(
  question: string,
  schema: ColumnSchema[],
  semanticLayer: any,
  conversationHistory: string | null,
): Promise<Record<string, any>> {
  const schemaSummary = JSON.stringify(
    schema.map((s) => ({ name: s.name, type: s.type, table: (s as any).table ?? '' })),
    null,
    2,
  );
  const semanticStr = semanticLayer?.toJson() ?? 'None';
  const systemPrompt = CLASSIFY_SYSTEM_PROMPT
    .replace('{schema}', schemaSummary)
    .replace('{semantic_layer}', semanticStr);
  const parts: string[] = [];
  if (conversationHistory) parts.push(`Conversation so far:\n${conversationHistory}\n`);
  parts.push(`User question: ${question}`);
  try {
    return await gemini.generateJson({ prompt: parts.join('\n'), system_instruction: systemPrompt, temperature: 0.1 });
  } catch {
    return { category: 'sql_query', needs_web_context: false, search_query: null };
  }
}
