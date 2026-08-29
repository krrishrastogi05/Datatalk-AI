import { getDb } from '../mongo';

export interface SessionDoc {
  _id: string;
  userId: string;
  title: string;
  filename: string;
  tableNames: string[];
  datasetKey: string;
  createdAt: Date;
  updatedAt: Date;
}

function collection() {
  return getDb().collection<SessionDoc>('sessions');
}

export async function createOrUpdateSession(opts: {
  sessionId: string;
  userId: string;
  filename: string;
  tableName: string;
  datasetKey: string;
}): Promise<SessionDoc> {
  const { sessionId, userId, filename, tableName, datasetKey } = opts;
  const now = new Date();

  const existing = await collection().findOne({ _id: sessionId });
  if (existing) {
    const tableNames = existing.tableNames.includes(tableName)
      ? existing.tableNames
      : [...existing.tableNames, tableName];
    await collection().updateOne(
      { _id: sessionId },
      { $set: { tableNames, datasetKey, updatedAt: now } },
    );
    return { ...existing, tableNames, datasetKey, updatedAt: now };
  }

  const doc: SessionDoc = {
    _id: sessionId,
    userId,
    title: filename,
    filename,
    tableNames: [tableName],
    datasetKey,
    createdAt: now,
    updatedAt: now,
  };
  await collection().insertOne(doc);
  return doc;
}

export async function getSession(sessionId: string): Promise<SessionDoc | null> {
  return collection().findOne({ _id: sessionId });
}

export async function touchSession(sessionId: string): Promise<void> {
  await collection().updateOne({ _id: sessionId }, { $set: { updatedAt: new Date() } });
}

export async function listSessionsByUser(userId: string): Promise<SessionDoc[]> {
  return collection().find({ userId }).sort({ updatedAt: -1 }).toArray();
}
