/**
 * Cloudflare R2 (S3-compatible) object storage. The rest of the app should
 * never import the AWS SDK directly — go through this module instead.
 */
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl as presign } from '@aws-sdk/s3-request-presigner';
import { config } from '../config';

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
  await getClient().send(
    new PutObjectCommand({ Bucket: config.r2Bucket, Key: key, Body: body, ContentType: contentType }),
  );
  return { key, url: publicUrlFor(key) };
}

export async function getObjectBuffer(key: string): Promise<Buffer> {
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
  await getClient().send(new DeleteObjectCommand({ Bucket: config.r2Bucket, Key: key }));
}

export async function resolveUrl(key: string): Promise<string> {
  return config.r2PublicUrl ? publicUrlFor(key) : getSignedUrl(key);
}
