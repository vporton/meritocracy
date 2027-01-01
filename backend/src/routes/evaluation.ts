import { parseReviewUrls } from '../services/research/reviews.js';
import express from 'express';
import { UserEvaluationFlow } from '../services/UserEvaluationFlow.js';
import { TaskManager } from '../services/TaskManager.js';
import { registerAllRunners } from '../runners/OpenAIRunners.js';
import { requireAuth, requireAdditionalConnections } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/privilegedAuth.js';
import { RESEARCH_EVALUATION_RUNNER } from '../services/research/evaluationJob.js';
import { prisma } from '../lib/prisma.js';
import { startApiSelfKeepAlive } from '../services/SelfPingKeepAlive.js';

const router = express.Router();
const evaluations = new UserEvaluationFlow(prisma);
registerAllRunners();

router.put('/reviews', requireAuth, async (req, res) => {
  let reviewUrls: string[];
  try {
    reviewUrls = parseReviewUrls(req.body?.reviewUrls);
  } catch {
    return res.status(400).json({ error: 'Enter public HTTPS URLs without credentials or fragments, one per line.' });
  }
  try {
    const updated = await prisma.user.updateMany({
      where: { id: (req as any).userId, isDeleted: false }, data: { reviewUrls },
    });
    if (!updated.count) return res.status(404).json({ error: 'User not found' });
    return res.json({ reviewUrls });
  } catch {
    return res.status(500).json({ error: 'Could not save reviews.' });
  }
});

router.get('/status', requireAuth, async (req, res) => {
  try {
    return res.json({ evaluation: await evaluations.getEvaluationResult((req as any).userId) });
  } catch {
    return res.status(500).json({ error: 'Failed to load the evaluation status' });
  }
});

router.get(['/diagnostics', '/review'], requireAdmin, async (req, res) => {
  const before = req.query.before === undefined ? undefined : Number(req.query.before);
  if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) {
    return res.status(400).json({ error: 'Invalid evaluation cursor' });
  }
  try {
    const tasks = await prisma.task.findMany({
      where: {
        runnerClassName: RESEARCH_EVALUATION_RUNNER, status: 'COMPLETED', isDeleted: false,
        ...(before === undefined ? {} : { id: { lt: before } }),
        OR: [
          { runnerData: { contains: '"disposition":"NO_RECOMMENDATION"' } },
          { runnerData: { contains: '"openDiscarded":true' } },
          { runnerData: { contains: '"disposition":"REVIEW_REQUIRED"' } },
          { runnerData: { contains: '"openReview":true' } },
        ],
      },
      select: {
        id: true, runnerData: true, completedAt: true,
        aiResults: { include: { sources: { orderBy: { ordinal: 'asc' } } } },
      },
      orderBy: { id: 'desc' },
      take: 25,
    });
    return res.json({
      evaluations: tasks.map(({ runnerData, ...task }) => ({ ...task, evaluation: JSON.parse(runnerData ?? '{}') })),
      nextBefore: tasks.length === 25 ? tasks[24].id : null,
    });
  } catch {
    return res.status(500).json({ error: 'Failed to load evaluation diagnostics' });
  }
});

router.post('/start', requireAuth, requireAdditionalConnections, async (req, res) => {
  const userId = (req as any).userId;
  try {
    const user = await prisma.user.findFirst({ where: { id: userId, isDeleted: false }, select: { onboarded: true } });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.onboarded) return res.status(400).json({ error: 'User is already onboarded' });

    const taskId = await evaluations.createEvaluationFlow(userId);
    const evaluation = await evaluations.getEvaluationResult(userId);
    if (evaluation?.status === 'NOT_STARTED' || evaluation?.status === 'INITIATED') {
      const stopKeepAlive = startApiSelfKeepAlive('user onboarding evaluation');
      void new TaskManager(prisma).runAllPendingTasks(taskId).finally(stopKeepAlive);
    }
    return res.status(202).json({ success: true, userId, evaluation });
  } catch (error) {
    console.error('Error starting evaluation:', error);
    return res.status(500).json({ error: 'Failed to start evaluation' });
  }
});

export default router;
