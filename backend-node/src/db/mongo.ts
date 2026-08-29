import { MongoClient, Db } from 'mongodb';
import { config } from '../config';

let client: MongoClient | null = null;
let db: Db | null = null;

export async function connectMongo(): Promise<Db> {
  if (db) return db;
  if (!config.mongodbUri) {
    throw new Error('MONGODB_URI is not set.');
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
