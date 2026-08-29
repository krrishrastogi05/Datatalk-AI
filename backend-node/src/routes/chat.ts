/**
 * POST /api/chat — Main chat endpoint.
 */
import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { getRuntimeSession } from '../session/runtime';
import { processQuestion } from '../agents/orchestrator';
import { addMessage } from '../db/models/messageModel';
import { getTool } from '../tools/registry';
import '../tools/chartTool';
import { ArtifactDoc } from '../db/models/artifactModel';

const router = Router();

router.post('/chat', async (req: Request, res: Response): Promise<void> => {
  try {
    const { session_id, question, options = {}, mode = 'auto', web_search = false } = req.body;

    if (!session_id) {
      res.status(404).json({ detail: 'Session not found. Please upload a file first.' });
      return;
    }

    const session = await getRuntimeSession(session_id);
    if (!session) {
      res.status(404).json({ detail: 'Session not found. Please upload a file first.' });
      return;
    }

    const mergedOptions = { ...options, mode, web_search };

    const cacheStr = (question as string).toLowerCase().trim() + JSON.stringify(mergedOptions, Object.keys(mergedOptions).sort());
    const cacheKey = crypto.createHash('md5').update(cacheStr).digest('hex');
    const cache = (session.cache = session.cache ?? {});

    if (cache[cacheKey]) {
      return void res.json({ ...cache[cacheKey], from_cache: true });
    }

    const result = await processQuestion(question, session, mergedOptions);
    const timestamp = new Date().toISOString();

    // Persist any generated chart images to R2 and attach their URLs.
    let chartArtifacts: ArtifactDoc[] = [];
    if (result.matplotlib_images?.length) {
      const chartUpload = getTool<{ sessionId: string; base64Png: string; name?: string }, ArtifactDoc>('chart_upload');
      chartArtifacts = await Promise.all(
        result.matplotlib_images.map((b64, i) =>
          chartUpload.run({ sessionId: session_id, base64Png: b64, name: `chart_${Date.now()}_${i}.png` }),
        ),
      );
    }

    const finalResult = { ...result, timestamp, from_cache: false, artifacts: chartArtifacts };

    if (Object.keys(cache).length < 20) {
      cache[cacheKey] = finalResult;
    }

    const messages = (session.messages = session.messages ?? []);
    messages.push({ role: 'user', content: question, timestamp });
    messages.push({ role: 'assistant', ...finalResult });

    await addMessage({ sessionId: session_id, role: 'user', content: question });
    await addMessage({
      sessionId: session_id,
      role: 'assistant',
      content: finalResult.answer,
      meta: {
        agent_used: finalResult.agent_used,
        sql_query: finalResult.sql_query,
        python_code: finalResult.python_code,
        chart: finalResult.chart,
        matplotlib_image: finalResult.matplotlib_image,
        matplotlib_images: finalResult.matplotlib_images,
        data: finalResult.data,
        confidence: finalResult.confidence,
        sources: finalResult.sources,
        suggestions: finalResult.suggestions,
        web_context: finalResult.web_context,
      },
    });

    res.json(finalResult);
  } catch (e: any) {
    res.status(500).json({ detail: `Error processing question: ${e.message}` });
  }
});

export default router;
