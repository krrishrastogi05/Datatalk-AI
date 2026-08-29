import { register } from './registry';
import { Tool } from './types';

export interface DdgResult {
  title?: string;
  description?: string;
  url?: string;
  [key: string]: any;
}

export interface SearchToolInput {
  query: string;
  max_results?: number;
}

async function duckDuckGoSearch(query: string, maxResults: number): Promise<DdgResult[]> {
  try {
    // duck-duck-scrape has a CommonJS export
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { search, SafeSearchType } = require('duck-duck-scrape');
    const result = await search(query, { safeSearch: SafeSearchType.OFF, locale: 'en-us' });
    return (result?.results ?? []).slice(0, maxResults).map((r: any) => ({
      title: r.title ?? '',
      description: r.description ?? r.snippet ?? '',
      url: r.url ?? r.href ?? '',
    }));
  } catch (e) {
    console.warn(`[WARN] DuckDuckGo search failed: ${e}`);
    return [];
  }
}

export async function duckDuckGoNews(query: string, maxResults: number): Promise<DdgResult[]> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { searchNews, SafeSearchType } = require('duck-duck-scrape');
    const result = await searchNews(query, { safeSearch: SafeSearchType.OFF });
    return (result?.results ?? []).slice(0, maxResults).map((r: any) => ({
      title: r.title ?? '',
      description: r.excerpt ?? r.description ?? '',
      url: r.url ?? '',
      date: r.date ?? '',
      source: r.source ?? '',
    }));
  } catch (e) {
    console.warn(`[WARN] DuckDuckGo news search failed: ${e}`);
    return [];
  }
}

export const searchTool: Tool<SearchToolInput, DdgResult[]> = {
  name: 'search',
  description: 'Searches the web via DuckDuckGo and returns title/description/url results.',
  run: ({ query, max_results = 5 }) => duckDuckGoSearch(query, max_results),
};

register(searchTool);
