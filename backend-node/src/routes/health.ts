import { Router } from 'express';
import { sessions } from '../session/runtime';

const router = Router();

router.get('/health', (_req, res) => {
  res.json({ status: 'ok', sessions: sessions.size });
});

export default router;
