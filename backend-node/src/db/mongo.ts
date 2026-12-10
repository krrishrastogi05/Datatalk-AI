import { MongoClient, Db } from 'mongodb';
import { config } from '../config';

let client: MongoClient | null = null;
let db: Db | null = null;

/** Minimal in-memory stand-in for the few collection ops the models use.
 * ponytail: data is lost on restart; set MONGODB_URI for persistence. */
function memoryDb(): Db {
  const stores = new Map<string, any[]>();
  const matches = (doc: any, filter: any) => Object.entries(filter).every(([k, v]) => doc[k] === v);
  const collection = (name: string) => {
    if (!stores.has(name)) stores.set(name, []);
    const docs = stores.get(name)!;
    return {
      findOne: async (filter: any) => docs.find((d) => matches(d, filter)) ?? null,
      insertOne: async (doc: any) => {
        const _id = doc._id ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        docs.push({ ...doc, _id });
        return { insertedId: _id };
      },
      updateOne: async (filter: any, update: any) => {
        const d = docs.find((x) => matches(x, filter));
        if (d) Object.assign(d, update.$set ?? {});
      },
      find: (filter: any) => {
        let out = docs.filter((d) => matches(d, filter));
        const cursor = {
          sort: (spec: Record<string, number>) => {
            const [[k, dir]] = Object.entries(spec);
            out = [...out].sort((a, b) => (a[k] > b[k] ? dir : a[k] < b[k] ? -dir : 0));
            return cursor;
          },
          limit: (n: number) => { out = out.slice(0, n); return cursor; },
          toArray: async () => out.map((d) => ({ ...d })),
        };
        return cursor;
      },
    };
  };
  return { collection } as unknown as Db;
}

export async function connectMongo(): Promise<Db> {
  if (db) return db;
  if (!config.mongodbUri) {
    console.warn('[WARN] MONGODB_URI not set — using in-memory store (sessions reset on restart).');
    db = memoryDb();
    return db;
  }
  client = new MongoClient(config.mongodbUri);
  await client.connect();
  db = client.db(config.mongodbDb);
  return db;
}

export function getDb(): Db {
  if (!db) throw new Error('Mongo not connected yet. Call connectMongo() at startup.');
  return db;
}

export async function closeMongo(): Promise<void> {
  if (client) await client.close();
  client = null;
  db = null;
}
