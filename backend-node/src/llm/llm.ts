/**
 * LLM client — single entry point for all model calls in this backend.
 * Talks to NVIDIA's OpenAI-compatible API (integrate.api.nvidia.com).
 * NVIDIA_MODELS is a comma-separated list tried in order: free endpoints get
 * overloaded or retired, so the next model takes over when one fails.
 */
import { config } from '../config';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Strips reasoning blocks and markdown fences some models wrap output in. */
export function cleanOutput(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*<\/think>/i, '').trim();
}

async function callModel(model: string, messages: object[], temperature: number): Promise<string> {
  const res = await fetch(`${config.nvidiaBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.nvidiaApiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, temperature, max_tokens: 4096, stream: false }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) throw new Error(`${model} → HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data: any = await res.json();
  const content = cleanOutput(data?.choices?.[0]?.message?.content ?? '');
  if (!content) throw new Error(`${model} → empty response`);
  return content;
}

class LlmClient {
  async generate(opts: {
    prompt: string;
    system_instruction?: string;
    temperature?: number;
    max_retries?: number;
    json_mode?: boolean;
  }): Promise<string> {
    const { prompt, system_instruction = '', temperature = 0.2, max_retries = 1, json_mode = false } = opts;
    if (!config.nvidiaApiKey) throw new Error('NVIDIA_API_KEY is not set.');

    let system = system_instruction;
    if (json_mode) system += '\n\nRespond with a single valid JSON object only. No markdown, no prose.';
    const messages = [
      ...(system.trim() ? [{ role: 'system', content: system.trim() }] : []),
      { role: 'user', content: prompt },
    ];

    const errors: string[] = [];
    for (let attempt = 0; attempt <= max_retries; attempt++) {
      for (const model of config.nvidiaModels) {
        try {
          return await callModel(model, messages, temperature);
        } catch (e: any) {
          errors.push(e.message);
          console.warn(`[WARN] LLM call failed: ${e.message}`);
        }
      }
      await sleep(2000 * (attempt + 1));
    }
    throw new Error(`LLM API failed: ${errors.slice(-3).join(' | ')}`);
  }

  async generateJson(opts: {
    prompt: string;
    system_instruction?: string;
    temperature?: number;
  }): Promise<Record<string, any>> {
    const response = await this.generate({ ...opts, json_mode: true });
    const stripped = response.replace(/^```(?:json)?\s*|\s*```$/g, '');

    try { return JSON.parse(stripped); } catch { /* fall through */ }

    const match = stripped.match(/\{[\s\S]*\}/);
    if (match) {
      try { return JSON.parse(match[0]); } catch { /* fall through */ }
    }

    throw new Error(`Could not parse JSON from LLM response: ${response.slice(0, 300)}`);
  }
}

export const llm = new LlmClient();
