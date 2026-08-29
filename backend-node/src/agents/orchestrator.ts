/**
 * Orchestrator — classifies a question, routes it to the right agent, then
 * assembles the explanation, confidence, sources and follow-ups into a
 * ChatResponse. Sub-agents live in their own modules; this file is the pipeline.
 */
import { runSqlAgent } from './sqlAgent';
import { runCodeAgent } from './codeAgent';
import { runSearchAgent, buildSearchQuery } from './searchAgent';
import { runExplainAgent } from './explainAgent';
import { handleGeneral } from './generalAgent';
import { classifyQuestion, STATISTICAL_KEYWORDS } from './classifier';
import { suggestFollowups } from './followupAgent';
import { getCombinedSchema, getPrimaryRows, getTotalRows, buildConversationHistory, createEmptyResult } from './sessionContext';
import { calculateConfidence } from '../core/confidence';
import { Session, ChatResponse, WebResult, AgentResult } from '../types';

async function runPrimaryAgent(
  question: string, session: Session, category: string, includeChart: boolean, totalRows: number,
): Promise<AgentResult> {
  if (category === 'general') {
    return handleGeneral(question, getCombinedSchema(session));
  }

  if (category === 'statistical_analysis') {
    const r = await runCodeAgent({ question, session });
    return {
      ...createEmptyResult('code_agent', { total_rows: totalRows }),
      python_code: r.python_code,
      matplotlib_image: r.matplotlib_images[0] ?? null,
      matplotlib_images: r.matplotlib_images,
      row_count: getPrimaryRows(session).length,
      error: r.error, stdout: r.stdout,
    };
  }

  if (category === 'web_search') {
    const r = await runSearchAgent({ query: buildSearchQuery(question) });
    return { ...createEmptyResult('search_agent', { total_rows: totalRows }), web_results: r.results };
  }

  // sql_query, visualization, or fallback → SQL agent
  const r = await runSqlAgent({ question, session, include_chart: includeChart || category === 'visualization' });
  const chart = r.chart && r.data ? { ...r.chart, data: r.data.slice(0, 50) } : r.chart;
  return {
    ...createEmptyResult('sql_agent', { total_rows: r.total_rows }),
    sql_query: r.sql_query, chart, data: r.data,
    columns_used: r.columns_used, row_count: r.row_count, error: r.error,
  };
}

export async function processQuestion(
  question: string,
  session: Session,
  options: Record<string, any> = {},
): Promise<ChatResponse> {
  const schema = getCombinedSchema(session);
  const includeChart = options.include_chart !== false;
  const includeWeb = options.include_web_search !== false;
  const webSearchToggle = options.web_search === true;
  const sensitiveColumns: string[] = options.sensitive_columns ?? [];
  const mode: string = options.mode ?? 'auto';
  const totalRows = getTotalRows(session);
  const conversationHistory = buildConversationHistory(session);

  // Step 1: Classify (or map an explicit mode) and apply keyword override.
  let category: string;
  let needsWeb = false;
  let searchQueryHint: string | null = null;

  if (mode === 'auto') {
    const cls = await classifyQuestion(question, schema, session.semanticLayer, conversationHistory);
    category = cls.category ?? 'sql_query';
    needsWeb = cls.needs_web_context === true && includeWeb;
    searchQueryHint = cls.search_query ?? null;
  } else {
    const modeMap: Record<string, string> = { sql: 'sql_query', analysis: 'statistical_analysis' };
    category = modeMap[mode] ?? 'sql_query';
  }

  // Safety net: LLMs occasionally misclassify statistical queries.
  // These keywords are also in the classifier prompt, but this ensures deterministic routing.
  if (mode === 'auto' && STATISTICAL_KEYWORDS.some((kw) => question.toLowerCase().includes(kw))) {
    category = 'statistical_analysis';
  }

  // Resolve search query once — used by both the parallel and supplemental paths.
  const resolvedSearchQuery = searchQueryHint ?? buildSearchQuery(question);

  // Step 2: Run primary agent (+ optional parallel web search).
  let result: AgentResult;
  let parallelWebResults: WebResult[] = [];

  if (webSearchToggle) {
    const [primary, web] = await Promise.all([
      runPrimaryAgent(question, session, category, includeChart, totalRows),
      runSearchAgent({ query: resolvedSearchQuery, max_results: 5 }),
    ]);
    result = primary;
    parallelWebResults = web.results;
  } else {
    result = await runPrimaryAgent(question, session, category, includeChart, totalRows);
  }

  // Step 3: Resolve web context — merge all web sources into a single array.
  let webResults: WebResult[] = result.web_results ?? parallelWebResults;
  if (needsWeb && category !== 'web_search' && !webSearchToggle) {
    try {
      webResults = (await runSearchAgent({ query: resolvedSearchQuery, max_results: 3 })).results;
    } catch { /* ignore */ }
  }
  if (parallelWebResults.length && !webResults.length) webResults = parallelWebResults;

  // Step 4: Build the answer (sensitive-column bypass, then Explain agent).
  const hasSensitiveData = sensitiveColumns.length > 0 && result.columns_used?.some(
    (c: string) => sensitiveColumns.map((s) => s.toLowerCase()).includes(c.toLowerCase()),
  );

  let answer: string;
  if (hasSensitiveData) {
    answer = '⚠️ **Security Notice:** The results contain sensitive columns. AI-generated summary is not available for this query.';
  } else {
    const explainData = result.data?.length ? result.data : result.stdout ? result.stdout : webResults.length ? webResults : [];
    try {
      answer = await runExplainAgent({
        question, result_data: explainData, agent_type: result.agent_used ?? 'unknown',
        sql_query: result.sql_query, python_code: result.python_code,
        columns_used: result.columns_used ?? [], row_count: result.row_count ?? 0,
        total_rows: result.total_rows ?? 0, web_results: webResults.length ? webResults : null,
        error: result.error, conversation_history: conversationHistory,
      });
    } catch (e: any) {
      answer = result.stdout ?? `Analysis complete. Error generating summary: ${e.message}`;
    }
  }
  if (category === 'general' && result.answer) answer = result.answer;

  // Step 5: Confidence, sources, follow-ups → final response.
  const suggestions = result.error ? [] : await suggestFollowups(question, answer, schema);
  const confidence = calculateConfidence({
    rows_used: result.row_count ?? 0, total_rows: result.total_rows ?? 0,
    columns_used: result.columns_used ?? [], schema, question,
    web_results: webResults, sql_error: result.error,
  });

  const sources: ChatResponse['sources'] = [];
  if (result.columns_used?.length) {
    sources.push({ type: 'column', value: `${result.columns_used.join(', ')} (${(result.row_count ?? 0).toLocaleString()} rows)` });
  }
  for (const wr of webResults.slice(0, 3)) {
    sources.push({ type: 'web', value: wr.title, url: wr.url });
  }

  return {
    answer, agent_used: result.agent_used ?? 'unknown',
    sql_query: result.sql_query ?? null, python_code: result.python_code ?? null,
    chart: result.chart ?? null, matplotlib_image: result.matplotlib_image ?? null,
    matplotlib_images: result.matplotlib_images ?? [],
    data: result.data ?? [], confidence, sources, suggestions,
    web_context: webResults, from_cache: false,
  };
}
