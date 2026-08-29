import { getDb } from '../mongo';

export type ArtifactType = 'chart' | 'csv' | 'report' | 'dataset';

export interface ArtifactDoc {
  _id?: any;
  sessionId: string;
  type: ArtifactType;
  name: string;
  key: string;
  url: string;
  metadata?: Record<string, any>;
  createdAt: Date;
}

function collection() {
  return getDb().collection<ArtifactDoc>('artifacts');
}

export async function addArtifact(opts: {
  sessionId: string;
  type: ArtifactType;
  name: string;
  key: string;
  url: string;
  metadata?: Record<string, any>;
}): Promise<ArtifactDoc> {
  const doc: ArtifactDoc = {
    sessionId: opts.sessionId,
    type: opts.type,
    name: opts.name,
    key: opts.key,
    url: opts.url,
    metadata: opts.metadata,
    createdAt: new Date(),
  };
  const res = await collection().insertOne(doc);
  return { ...doc, _id: res.insertedId };
}

export async function listArtifacts(sessionId: string): Promise<ArtifactDoc[]> {
  return collection().find({ sessionId }).sort({ createdAt: -1 }).toArray();
}
