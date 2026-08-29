/**
 * GET /api/sessions               — list sessions for a user (chat history)
 * GET /api/session/:id            — session metadata + table schema + recent messages
 * GET /api/session/:id/artifacts  — artifacts (charts, datasets, reports)
 */
import { Router, Request, Response } from 'express';
import { getSession, listSessionsByUser } from '../db/models/sessionModel';
import { getRecentMessages } from '../db/models/messageModel';
import { listArtifacts } from '../db/models/artifactModel';
import { getRuntimeSession } from '../session/runtime';

const router = Router();

router.get('/sessions', async (req: Request, res: Response): Promise<void> => {
  const userId = (req.query.user_id as string) || 'anonymous';
  const sessions = await listSessionsByUser(userId);
  res.json({ sessions });
});

router.get('/session/:id', async (req: Request, res: Response): Promise<void> => {
  const id = req.params.id as string;
  const sessionDoc = await getSession(id);
  if (!sessionDoc) {
    res.status(404).json({ detail: 'Session not found' });
    return;
  }

  const messages = await getRecentMessages(id, 15);

  // Hydrate the runtime session so we can hand back table schema/quality —
  // needed for the frontend to fully resume a past chat without re-uploading.
  let tables: Record<string, any> = {};
  try {
    const runtime = await getRuntimeSession(id);
    if (runtime?.tables) {
      tables = Object.fromEntries(
        Object.entries(runtime.tables).map(([name, meta]) => [
          name,
          {
            filename: meta.filename,
            schema: meta.schema,
            data_quality: meta.data_quality,
            anomalies: meta.anomalies,
            row_count: meta.rows.length,
            column_count: meta.schema.length,
          },
        ]),
      );
    }
  } catch {
    // Dataset may be unavailable (e.g. R2 object missing) — still return what we have.
  }

  res.json({ session: sessionDoc, messages, tables });
});

router.get('/session/:id/artifacts', async (req: Request, res: Response): Promise<void> => {
  const artifacts = await listArtifacts(req.params.id as string);
  res.json({ artifacts });
});

export default router;
