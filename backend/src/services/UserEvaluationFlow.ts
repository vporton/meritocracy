import type { PrismaClient } from '@prisma/client';
import { enqueueResearchEvaluation, summarizeResearchTask, userResearchTasks } from './research/evaluationJob.js';

export class UserEvaluationFlow {
  constructor(private readonly prisma: PrismaClient) {}

  createEvaluationFlow(userId: number, options?: { force?: boolean }): Promise<number> {
    return enqueueResearchEvaluation(this.prisma, userId, options);
  }

  async getEvaluationResult(userId: number) {
    return summarizeResearchTask(await this.prisma.task.findFirst({
      where: userResearchTasks(userId), orderBy: { id: 'desc' },
    }));
  }
}
