import { v4 as uuidv4 } from 'uuid';
import { putObject } from '../storage/r2';
import { addArtifact, ArtifactDoc } from '../db/models/artifactModel';
import { register } from './registry';
import { Tool } from './types';

export interface ChartToolInput {
  sessionId: string;
  base64Png: string;
  name?: string;
}

export const chartTool: Tool<ChartToolInput, ArtifactDoc> = {
  name: 'chart_upload',
  description: 'Uploads a base64 PNG chart to R2 and records it as a session artifact.',
  run: async ({ sessionId, base64Png, name }) => {
    const buffer = Buffer.from(base64Png, 'base64');
    const key = `artifacts/${sessionId}/${name ?? uuidv4()}.png`;
    const { url } = await putObject(key, buffer, 'image/png');
    return addArtifact({ sessionId, type: 'chart', name: name ?? key, key, url });
  },
};

register(chartTool);
