import { getDb } from '../mongo';

export interface MessageDoc {
  _id?: any;
  sessionId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  meta?: Record<string, any>;
  createdAt: Date;
}

function collection() {
  return getDb().collection<MessageDoc>('messages');
}

export async function addMessage(opts: {
  sessionId: string;
  role: MessageDoc['role'];
  content: string;
  meta?: Record<string, any>;
}): Promise<void> {
  await collection().insertOne({
    sessionId: opts.sessionId,
    role: opts.role,
    content: opts.content,
    meta: opts.meta,
    createdAt: new Date(),
  });
}

export async function getRecentMessages(sessionId: string, limit = 15): Promise<MessageDoc[]> {
  const docs = await collection()
    .find({ sessionId })
    .sort({ createdAt: -1 })
    .limit(limit)
    .toArray();
  return docs.reverse();
}
