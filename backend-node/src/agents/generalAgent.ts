/**
 * General agent — handles greetings and meta-questions about the dataset
 * (overview, schema, "what can you ask"). No LLM call; deterministic.
 */
import { ColumnSchema, AgentResult } from '../types';
import { createEmptyResult } from './sessionContext';

export function handleGeneral(question: string, schema: ColumnSchema[]): AgentResult {
  const qLower = question.toLowerCase().trim();
  const datasetKw = ['about', 'describe', 'overview', 'summary', 'tell me', 'what is this', 'column', 'schema', 'fields', 'contain', 'dataset', 'file'];
  const greetings = ['hello', 'hi', 'hey', 'what can you do'];
  const isGreeting = greetings.some((g) => qLower.includes(g));
  const isDataset = datasetKw.some((k) => qLower.includes(k));

  if (!isDataset && !isGreeting) {
    return createEmptyResult('general', { answer: 'I can help you explore your dataset. Try asking: "What is this dataset about?"' });
  }

  const numeric = schema.filter((s) => ['INTEGER', 'REAL'].includes(s.type));
  const text = schema.filter((s) => s.type === 'TEXT');
  const dates = schema.filter((s) => ['DATETIME'].includes(s.type));

  const groups: string[] = [];
  if (text.length) groups.push(`**Labels & categories** — ${text.slice(0, 6).map((c) => c.name).join(', ')}`);
  if (numeric.length) groups.push(`**Numbers & measurements** — ${numeric.slice(0, 5).map((c) => c.name).join(', ')}`);
  if (dates.length) groups.push(`**Dates & timestamps** — ${dates.map((c) => c.name).join(', ')}`);

  const examples: string[] = [];
  if (numeric.length && text.length) examples.push(`"What is the total ${numeric[0].name} by ${text[0].name}?"`);
  if (dates.length && numeric.length) examples.push(`"Show ${numeric[0].name} trends over time as a line chart"`);
  if (numeric.length >= 2) examples.push(`"Run a correlation analysis on ${numeric[0].name} and ${numeric[1].name}"`);
  if (text.length) examples.push(`"What are the top 10 ${text[0].name} by count?"`);

  const greeting = isGreeting ? "Hello! I'm DataTalk — ask me anything about your data.\n\n" : '';
  const answer = `${greeting}## Your dataset at a glance\n\nIt contains **${schema.length} columns** of information:\n\n${groups.map((g) => `- ${g}`).join('\n')}\n\n---\n\n**Here are some things you can ask:**\n\n${examples.slice(0, 4).map((e) => `- ${e}`).join('\n')}`;

  return createEmptyResult('general', { answer });
}
