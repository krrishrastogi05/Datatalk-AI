/**
 * Cloudflare R2 (S3-compatible) object storage. The rest of the app should
 * never import the AWS SDK directly — go through this module instead.
 */
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl as presign } from '@aws-sdk/s3-request-presigner';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { config } from '../config';

/** ponytail: without R2 creds objects go to local disk (ephemeral on Render);
 * set R2_* env vars for durable storage. */
const r2Enabled = Boolean(config.r2AccountId && config.r2AccessKeyId && config.r2SecretAccessKey);
const localDir = path.join(os.tmpdir(), 'datatalk-objects');
const localPath = (key: string) => path.join(localDir, key.replace(/\.\./g, '_'));

let client: S3Client | null = null;

function getClient(): S3Client {
  if (client) return client;
  if (!config.r2AccountId || !config.r2AccessKeyId || !config.r2SecretAccessKey) {
    throw new Error('R2 credentials are not configured (R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY).');
  }
  client = new S3Client({
    region: 'auto',
    endpoint: `https://${config.r2AccountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: config.r2AccessKeyId,
      secretAccessKey: config.r2SecretAccessKey,
    },
  });
  return client;
}

function publicUrlFor(key: string): string {
  if (config.r2PublicUrl) return `${config.r2PublicUrl.replace(/\/$/, '')}/${key}`;
  return '';
}

export async function putObject(
  key: string,
  body: Buffer | string,
  contentType: string,
): Promise<{ key: string; url: string }> {
  if (!r2Enabled) {
    fs.mkdirSync(path.dirname(localPath(key)), { recursive: true });
    fs.writeFileSync(localPath(key), body);
    const url = contentType.startsWith('image/')
      ? `data:${contentType};base64,${Buffer.from(body).toString('base64')}`
      : '';
    return { key, url };
  }
  await getClient().send(
    new PutObjectCommand({ Bucket: config.r2Bucket, Key: key, Body: body, ContentType: contentType }),
  );
  return { key, url: publicUrlFor(key) };
}

export async function getObjectBuffer(key: string): Promise<Buffer> {
  if (!r2Enabled) return fs.readFileSync(localPath(key));
  const res = await getClient().send(new GetObjectCommand({ Bucket: config.r2Bucket, Key: key }));
  const stream = res.Body as NodeJS.ReadableStream;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export async function getSignedUrl(key: string, ttlSeconds = 3600): Promise<string> {
  const command = new GetObjectCommand({ Bucket: config.r2Bucket, Key: key });
  return presign(getClient(), command, { expiresIn: ttlSeconds });
}

export async function deleteObject(key: string): Promise<void> {
  if (!r2Enabled) return fs.rmSync(localPath(key), { force: true });
  await getClient().send(new DeleteObjectCommand({ Bucket: config.r2Bucket, Key: key }));
}

export async function resolveUrl(key: string): Promise<string> {
  if (!r2Enabled) return '';
  return config.r2PublicUrl ? publicUrlFor(key) : getSignedUrl(key);
}
