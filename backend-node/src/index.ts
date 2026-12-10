import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { spawn, ChildProcess } from 'child_process';
import app, { logger } from './app';
import { config } from './config';
import { connectMongo, closeMongo } from './db/mongo';
import { sessions } from './session/runtime';

const PORT = config.port;
let sidecarProcess: ChildProcess | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function isSidecarHealthy(): Promise<boolean> {
  try {
    const res = await fetch(`${config.sidecarUrl}/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Launches the Python sidecar (statistical/Python analysis) if it isn't
 * already running. Best-effort — if Python/venv isn't set up, SQL/chat
 * still works, only the code-execution agent degrades gracefully. */
async function ensureSidecar(): Promise<void> {
  if (await isSidecarHealthy()) {
    logger.info('Sidecar already running');
    return;
  }

  const sidecarDir = path.join(__dirname, '../../sidecar');
  const venvPython = process.env.SIDECAR_PYTHON || (process.platform === 'win32'
    ? path.join(sidecarDir, 'venv', 'Scripts', 'python.exe')
    : path.join(sidecarDir, 'venv', 'bin', 'python'));

  if (!process.env.SIDECAR_PYTHON && !fs.existsSync(venvPython)) {
    logger.warn(
      `Sidecar venv not found at ${venvPython} — statistical/Python analysis will be unavailable. ` +
      `Set it up with: cd sidecar && python -m venv venv && venv/Scripts/pip install -r requirements.txt`,
    );
    return;
  }

  sidecarProcess = spawn(venvPython, ['main.py'], { cwd: sidecarDir, stdio: 'ignore' });
  sidecarProcess.on('error', (err) => logger.error(err, 'Failed to start sidecar'));
  sidecarProcess.unref();

  for (let i = 0; i < 20; i++) {
    await sleep(500);
    if (await isSidecarHealthy()) {
      logger.info('Sidecar started');
      return;
    }
  }
  logger.warn('Sidecar did not report healthy within 10s — it may still be starting up.');
}

async function startup(): Promise<void> {
  fs.mkdirSync(config.sessionsDir, { recursive: true });
  fs.mkdirSync(config.uploadDir, { recursive: true });

  await connectMongo();
  logger.info('Database ready');

  await ensureSidecar();
}

async function main(): Promise<void> {
  await startup();

  const server = app.listen(PORT, () => {
    logger.info(`DataTalk Node backend listening on port ${PORT}`);
  });

  const shutdown = (): void => {
    logger.info('Shutting down…');
    sessions.clear();
    sidecarProcess?.kill();
    void closeMongo();
    server.close(() => process.exit(0));
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  logger.error(err, 'Fatal startup error');
  process.exit(1);
});
