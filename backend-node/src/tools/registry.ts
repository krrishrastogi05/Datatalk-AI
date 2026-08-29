import { Tool } from './types';

const registry = new Map<string, Tool<any, any>>();

export function register(tool: Tool<any, any>): void {
  registry.set(tool.name, tool);
}

export function getTool<I = any, O = any>(name: string): Tool<I, O> {
  const tool = registry.get(name);
  if (!tool) throw new Error(`Tool '${name}' is not registered.`);
  return tool;
}

export function listTools(): Tool<any, any>[] {
  return [...registry.values()];
}
