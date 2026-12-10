/**
 * POST /api/export-pdf — Generate PDF report. Mirrors Python backend/app/routes/export.py.
 */
import { Router, Request, Response } from 'express';
import { getRuntimeSession } from '../session/runtime';
import { generatePdfReport } from '../utils/pdfGenerator';

const router = Router();

router.post('/export-pdf', async (req: Request, res: Response): Promise<void> => {
  try {
    const { session_id, messages = [], template_info = null, attachments = null } = req.body;

    // Rehydrates from Mongo + R2 if this process restarted since the chat.
    const session = session_id ? await getRuntimeSession(session_id) : null;
    if (!session) {
      res.status(404).json({ detail: 'Session not found.' });
      return;
    }

    const tables = session.tables ?? {};

    const pdfBytes = await generatePdfReport({ messages, tables, semanticLayer: session.semanticLayer, template_info, attachments });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename=DataTalk_Report.pdf');
    res.send(pdfBytes);
  } catch (e: any) {
    res.status(500).json({ detail: `PDF generation failed: ${e.message}` });
  }
});

export default router;
