/**
 * Follow-up agent — suggests next questions a business user might ask.
 */
import { gemini } from '../llm/gemini';
import { ColumnSchema } from '../types';

export async function suggestFollowups(question: string, answer: string, schema: ColumnSchema[]): Promise<string[]> {
  const colNames = schema.slice(0, 20).map((s) => `${(s as any).table ?? ''}.${s.name}`).join(', ');
  const prompt = `A user asked: "${question}"\nThe answer was: "${answer.slice(0, 300)}"\nAvailable columns: ${colNames}\n\nSuggest exactly 3 short follow-up questions a business user might ask next. Respond ONLY as JSON: {"suggestions": ["...", "...", "..."]}`;
  try {
    const result = await gemini.generateJson({ prompt, temperature: 0.4 });
    return (result.suggestions as string[]).filter((s) => typeof s === 'string').slice(0, 3);
  } catch {
    return [];
  }
}
