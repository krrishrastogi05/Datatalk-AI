import { sidecarExecuteCode, ExecuteCodeResult } from '../utils/sidecarClient';
import { register } from './registry';
import { Tool } from './types';

export interface PythonToolInput {
  code: string;
  session_id?: string;
  rows?: Record<string, any>[];
  timeout_s?: number;
}

export const pythonTool: Tool<PythonToolInput, ExecuteCodeResult> = {
  name: 'python',
  description: 'Executes Python (pandas/matplotlib/scipy) code in the sandboxed sidecar.',
  run: (input) => sidecarExecuteCode(input),
};

register(pythonTool);
