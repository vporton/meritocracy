import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient, Task, User } from '@prisma/client';
import type { ReasoningEffort } from 'openai/resources';
import { TaskStatus } from '../../types/task.js';
import emailService from '../EmailService.js';
import { GlobalDataService } from '../GlobalDataService.js';
import { openai } from '../openai.js';
import { isConfigValueTrue } from '../utils.js';
import { AssessmentModel, hasBaseline, makeRun, selectAssessment, type AssessmentPair, type Run } from './assessment.js';
import { VerifiedWorks, type ResearchAccount } from './verifiedWorks.js';

export const RESEARCH_EVALUATION_RUNNER = 'ResearchAssessmentRunner';
const leaseMs = 6 * 60 * 1_000; // Snapshot, up to three pairs, one restricted retry, and persistence.
const retryMs = 3 * 60 * 1_000;
const assessmentTimeoutMs = 65_000;
const maxAttempts = 2;

type UserSnapshot = Pick<User, 'id' | 'name' | 'orcidId' | 'githubHandle' | 'githubAccountId' |
  'bitbucketHandle' | 'gitlabHandle' | 'onboarded' | 'evaluationBlockReason'>;
type Disposition = 'APPLIED' | 'NO_RECOMMENDATION';
type JobData = {
  userId: number;
  attempt: number;
  disposition?: Disposition | 'REVIEW_REQUIRED';
  accountSnapshot?: string;
  reason?: string;
  reviewReason?: string; // Legacy completed tasks
  openDiscarded?: boolean;
  samples?: { restricted: string; open: string }[];
  selection?: ReturnType<typeof selectAssessment>;
};

function jobData(task: Pick<Task, 'runnerData'>): JobData {
  return JSON.parse(task.runnerData ?? '{}');
}

export function userResearchTasks(userId: number): Prisma.TaskWhereInput {
  return { runnerClassName: RESEARCH_EVALUATION_RUNNER, isDeleted: false, runnerData: { startsWith: '{"userId":' + userId + ',' } };
}

export function summarizeResearchTask(task: Pick<Task, 'id' | 'runnerData' | 'status'> | null) {
  if (!task) return null;
  const data = jobData(task);
  const reason = data.reason ?? data.reviewReason;
  return {
    taskId: task.id,
    status: data.disposition === 'REVIEW_REQUIRED' ? 'NO_RECOMMENDATION' : data.disposition ?? task.status,
    reason: reason === 'REVIEW_REQUIRED' ? 'BASELINE_UNAVAILABLE' : reason ?? null,
  };
}

const userSelection = {
  id: true, name: true, orcidId: true, githubHandle: true, githubAccountId: true,
  bitbucketHandle: true, gitlabHandle: true, onboarded: true, evaluationBlockReason: true,
} as const;

async function lockUser(tx: Prisma.TransactionClient, userId: number): Promise<UserSnapshot | null> {
  await tx.$queryRaw`SELECT id FROM "users" WHERE id = ${userId} FOR UPDATE`;
  return tx.user.findFirst({ where: { id: userId, isDeleted: false }, select: userSelection });
}

export async function enqueueResearchEvaluation(
  prisma: PrismaClient, userId: number, { force = false } = {},
): Promise<number> {
  return prisma.$transaction(async tx => {
    if (!await lockUser(tx, userId)) throw new Error('Participant unavailable');
    const latest = await tx.task.findFirst({ where: userResearchTasks(userId), orderBy: { id: 'desc' } });
    if (latest && (latest.status === TaskStatus.NOT_STARTED || latest.status === TaskStatus.INITIATED ||
        !force && latest.completedAt && Date.now() - latest.completedAt.getTime() < retryMs)) return latest.id;
    const data: JobData = { userId, attempt: 0 };
    const task = await tx.task.create({
      data: { runnerClassName: RESEARCH_EVALUATION_RUNNER, runnerData: JSON.stringify(data), isNeverDeleted: true },
    });
    return task.id;
  });
}

function defaultDependencies() {
  const model = new AssessmentModel((payload, signal) =>
    openai.responses.create(payload, { signal, maxRetries: 0 }), {
    model: process.env.OPENAI_MODEL || 'gpt-5',
    reasoning: isConfigValueTrue(process.env.OPENAI_NO_REASONING) ? null : {
      effort: (process.env.OPENAI_OVERRIDE_REASONING_EFFORT || 'medium') as ReasoningEffort,
    },
    webCalls: Math.min(12, Math.max(1, Number.parseInt(process.env.OPENAI_OVERRIDE_MAX_TOOL_CALLS ?? '', 10) || 8)),
    fake: isConfigValueTrue(process.env.OPEN_AI_FAKE),
  });
  const works = new VerifiedWorks({
    orcidSandbox: process.env.ORCID_DOMAIN === 'sandbox.orcid.org',
    orcidToken: process.env.ORCID_RESEARCH_TOKEN,
    githubToken: process.env.GITHUB_RESEARCH_TOKEN,
  });
  return {
    model, works, getGdp: () => GlobalDataService.getWorldGdp(),
    notify: (user: UserSnapshot) => emailService.sendEvaluationStatusChangeEmail(
      user.id, user.name, user.evaluationBlockReason === 'CRACKPOT' ? 'CRACKPOT' : 'NOT_ACTIVE_OR_WRITER', 'ACTIVE_RESEARCHER',
    ),
  };
}

export class ResearchEvaluationJob {
  constructor(private readonly prisma: PrismaClient, private readonly deps = defaultDependencies()) {}

  async execute(task: Task): Promise<boolean> {
    const data = jobData(task);
    const now = new Date();
    const lease = new Date(now.getTime() + leaseMs);
    const claim = { id: task.id, runnerClassName: RESEARCH_EVALUATION_RUNNER, status: TaskStatus.INITIATED, lockTime: lease, isDeleted: false };
    data.attempt += 1;
    const acquired = await this.prisma.task.updateMany({
      where: {
        id: task.id,
        runnerClassName: RESEARCH_EVALUATION_RUNNER,
        isDeleted: false,
        runnerData: task.runnerData,
        OR: [{ status: TaskStatus.NOT_STARTED }, { status: TaskStatus.INITIATED, lockTime: { lte: now } }],
      },
      data: { status: TaskStatus.INITIATED, lockTime: lease, runnerData: JSON.stringify(data) },
    });
    if (!acquired.count) return false;

    const user = await this.prisma.user.findFirst({
      where: { id: data.userId, isDeleted: false }, select: userSelection,
    });
    const available = user && data.attempt <= maxAttempts;
    data.accountSnapshot = user ? accountSnapshot(user) : undefined;
    const history = available && data.accountSnapshot ? await this.history(data.userId, task.id, data.accountSnapshot) : [];
    const { pairs, runs } = available
      ? await this.assess(user, task.createdAt.toISOString(), history.length ? 1 : 3)
      : { pairs: [], runs: [] };
    const selection = selectAssessment(pairs, history);
    data.samples = pairs.map(pair => ({ restricted: pair.restricted.id, open: pair.open.id }));
    data.openDiscarded = pairs.some(pair => pair.open.status === 'DISCARDED');

    // The task lease and entitlement are committed together. An expired or
    // cancelled worker cannot publish a stale recommendation.
    const outcome = await this.prisma.$transaction(async tx => {
      const latest = await lockUser(tx, data.userId);
      const changed = !user || !latest || !sameAccount(user, latest);
      const applied = Boolean(selection && !changed);
      data.disposition = applied ? 'APPLIED' : 'NO_RECOMMENDATION';
      data.selection = !changed ? selection : undefined;
      data.reason = applied ? undefined :
        changed ? 'ACCOUNT_SNAPSHOT_CHANGED' :
        !available ? 'RETRIES_EXHAUSTED' :
        pairs.find(pair => !hasBaseline(pair))?.restricted.status ?? 'BASELINE_UNAVAILABLE';

      const done = await tx.task.updateMany({
        where: { ...claim, lockTime: { equals: lease, gt: new Date() } },
        data: { status: TaskStatus.COMPLETED, completedAt: new Date(), lockTime: null, runnerData: JSON.stringify(data) },
      });
      if (!done.count) return null;
      for (const run of runs) {
        await this.persistRun(tx, task.id, run);
      }
      if (selection && !changed && latest) {
        await tx.user.update({
          where: { id: latest.id },
          data: {
            onboarded: true,
            shareInGDP: selection.selected.worthAsFractionOfGDP,
            evaluationBlockedTill: null,
            evaluationBlockReason: null,
          },
        });
        return { activated: !latest.onboarded };
      }
      return { activated: false };
    });

    if (outcome?.activated && user && !this.deps.model.config.fake) await this.deps.notify(user).catch(() => {
      console.warn('Evaluation completed, but the status email could not be sent for task', task.id);
    });
    return outcome !== null;
  }

  private async assess(user: UserSnapshot, asOf: string, count: number): Promise<{ pairs: AssessmentPair[]; runs: Run[] }> {
    const { model, works } = this.deps;
    const gdp = model.config.fake ? null : await this.deps.getGdp();
    const account = { orcidId: user.orcidId, githubHandle: user.githubHandle, githubAccountId: user.githubAccountId };
    const openIdentity = {
      name: user.name, orcidId: user.orcidId, githubHandle: user.githubHandle,
      bitbucketHandle: user.bitbucketHandle, gitlabHandle: user.gitlabHandle,
    };
    // Snapshot only server-authenticated connections. The ORCID/GitHub account
    // ID and provider credentials are never sent as tool outputs.
    const loadManifest = () => model.config.fake ? [] :
      works.snapshot(account, AbortSignal.timeout(20_000)).catch(() => undefined);
    let manifest = await loadManifest();
    const assessBaseline = () => {
      if (!manifest) return makeRun('restricted', 'FAILED', 'Verified provider snapshot could not be fetched.');
      if (!manifest.length && !model.config.fake) return makeRun('restricted', 'NO_VERIFIED_EVIDENCE',
        'No eligible public works, or a legacy GitHub connection requires verification.');
      const signal = AbortSignal.timeout(assessmentTimeoutMs);
      return model.restricted(works.scope(manifest, signal), { orcidId: user.orcidId, githubHandle: user.githubHandle },
        gdp, asOf, signal);
    };
    const pairs: AssessmentPair[] = [];
    const runs: Run[] = [];
    let retryAvailable = true;
    for (let i = 0; i < count; i++) {
      const openAssessment = model.open(openIdentity, gdp, asOf, AbortSignal.timeout(assessmentTimeoutMs));
      let restricted = await assessBaseline();
      if (restricted.status === 'FAILED' && retryAvailable) {
        runs.push(restricted);
        retryAvailable = false;
        if (!manifest) manifest = await loadManifest();
        restricted = await assessBaseline();
      }
      const open = await openAssessment;
      const pair = { restricted, open };
      runs.push(restricted, open);
      pairs.push(pair);
      if (!hasBaseline(pair)) break;
    }
    return { pairs, runs };
  }

  private async persistRun(tx: Prisma.TransactionClient, taskId: number, run: Run) {
    await tx.aiResult.create({
      data: {
        customId: run.id, taskId, resultKind: 'worth_' + run.stream,
        status: run.status === 'VALID' ? 'SUCCEEDED' : run.status,
        responseReceived: new Date(), errorMessage: run.status === 'FAILED' ? run.explanation : undefined,
        result: {
          assessment: run.assessment ?? null, disposition: run.status, explanation: run.explanation ?? null, responseIds: run.responseIds,
          model: this.deps.model.config.model, fake: this.deps.model.config.fake,
        },
        sources: { create: run.sources.map((url, ordinal) => ({ url, ordinal })) },
      },
    });
  }

  private async history(userId: number, taskId: number, snapshot: string): Promise<AssessmentPair[]> {
    const tasks = await this.prisma.task.findMany({
      where: {
        ...userResearchTasks(userId), id: { lt: taskId }, status: TaskStatus.COMPLETED,
        AND: [
          { runnerData: { contains: '"disposition":"APPLIED"' } },
          { runnerData: { contains: '"accountSnapshot":"' + snapshot + '"' } },
        ],
      },
      include: { aiResults: true },
      orderBy: { id: 'desc' },
      take: 3,
    });
    return tasks.flatMap(task => {
      const data = jobData(task);
      return [...(data.samples ?? [])].reverse().flatMap(ids => {
        const sample = (stream: 'restricted' | 'open'): Run | undefined => {
          const result = task.aiResults.find(row => row.customId === ids[stream] && row.resultKind === 'worth_' + stream);
          if (!result) return undefined;
          const payload = result.result as ({ assessment?: Run['assessment']; fake?: boolean }) | null;
          if (!payload || payload.fake !== this.deps.model.config.fake) return undefined;
          return {
            id: ids[stream], stream, status: result.status === 'SUCCEEDED' ? 'VALID' : 'FAILED',
            assessment: payload.assessment, sources: [], responseIds: [],
          };
        };
        const restricted = sample('restricted');
        if (!restricted) return [];
        const pair = { restricted, open: sample('open') ?? makeRun('open', 'NOT_RUN') };
        return hasBaseline(pair) ? [pair] : [];
      });
    }).slice(0, 2);
  }
}

function sameAccount(previous: ResearchAccount, current: ResearchAccount): boolean {
  return previous.orcidId === current.orcidId && previous.githubAccountId === current.githubAccountId &&
    previous.githubHandle === current.githubHandle;
}

function accountSnapshot(account: ResearchAccount): string {
  return createHash('sha256').update(JSON.stringify([account.orcidId, account.githubAccountId, account.githubHandle])).digest('hex');
}
