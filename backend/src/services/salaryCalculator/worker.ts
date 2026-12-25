import type { Task } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import emailService from '../EmailService.js';
import { GlobalDataService } from '../GlobalDataService.js';
import { startApiSelfKeepAlive } from '../SelfPingKeepAlive.js';
import { createResearchModel } from '../research/model.js';
import { formatAnnualSalary, registrationUrl } from './input.js';
import { orderScope, purgeExpiredSalaryOrders, readOrder, reserveSalaryMention, salaryStatus, updateSalaryOrder, type SalaryOrderData } from './orders.js';
import { findXOptIn, publishSalaryPost, salaryShareUrl, SalaryPostError } from './x.js';

const leaseMs = 150_000;
const externalContactTimeoutMs = 90_000;
const publicAssessmentInstructions = '\nThis is a public, one-time SciWard estimate. Use only attributed public work. ' +
  'Do not infer contributions from email domains, names, or similarly named accounts. ' +
  'If only an email is given, require an exact public association between that address and the work or its author. ' +
  'If both a GitHub and ORCID identity are supplied, require credible evidence they belong to the same person. ' +
  'Do not use or infer demographic characteristics or other personal information in the recommendation.';

async function assess(task: Task, order: SalaryOrderData): Promise<NonNullable<SalaryOrderData['result']>> {
  const model = createResearchModel();
  if (model.config.fake) return { kind: 'complete', annualUsd: '100000', simulated: true };
  const gdp = await GlobalDataService.getWorldGdp();
  if (!gdp || !Number.isFinite(gdp)) throw new Error('World GDP unavailable');
  const identity = {
    name: order.subjectName ?? null,
    githubHandle: order.githubHandle,
    orcidId: order.orcidId,
    email: order.githubHandle || order.orcidId ? null : order.subjectEmail,
  };
  const run = await model.open(identity, gdp, task.createdAt.toISOString(), AbortSignal.timeout(65_000), publicAssessmentInstructions);

  if (run.status === 'FAILED') throw new Error('Salary research failed');
  if (run.status !== 'VALID' || !run.assessment) return { kind: 'noRecommendation' };

  const dollars = Math.round(run.assessment.worthAsFractionOfGDP * gdp);
  if (!Number.isSafeInteger(dollars) || dollars < 0) throw new Error('Invalid annual salary');
  return { kind: 'complete', annualUsd: String(dollars) };
}

async function sendResult(order: SalaryOrderData, result: NonNullable<SalaryOrderData['result']>) {
  const text = result.kind === 'complete'
    ? (result.simulated ? 'SciWard’s example annual salary in test mode is ' :
      'SciWard’s recommended annual salary for the person you submitted is ') + formatAnnualSalary(BigInt(result.annualUsd)) + ' USD.'
    : result.kind === 'noRecommendation'
      ? 'SciWard could not make a salary recommendation from the attributable public work available for this request.'
      : 'SciWard could not complete your salary assessment. If you paid for this request, please contact https://science-dao.org/contact/.';
  const share = result.kind === 'complete' && !result.simulated
    ? '\n\nShare from your X account: ' + salaryShareUrl(order, BigInt(result.annualUsd)) : '';
  await emailService.sendSalaryCalculatorEmail(order.payerEmail, 'Your SciWard salary calculator result',
    text + share + '\n\nPlease register for free with SciWard at ' + registrationUrl() + '.');
}

async function executeOrder(task: Task) {
  const order = readOrder(task);
  const lease = new Date(Date.now() + leaseMs);
  if (!await updateSalaryOrder(task, order, { status: salaryStatus.running, lockTime: lease })) return;
  let current: Task = { ...task, status: salaryStatus.running, lockTime: lease };

  // A worker that died while contacting a provider might have succeeded.
  // Leave delivery marked uncertain to prevent duplicate mail or X posts.
  if (order.delivery) {
    await finish(current, order);
    return;
  }

  let result = order.result;
  if (!result) {
    order.attempts = (order.attempts ?? 0) + 1;
    if (!await updateSalaryOrder(current, order, {})) return;
    current = { ...current, runnerData: JSON.stringify(order) };
    if (order.attempts <= 2) {
      try {
        result = await assess(task, order);
      } catch {
        console.warn('Salary assessment attempt failed for task', task.id);
        if (order.attempts < 2) {
          await updateSalaryOrder(current, order, { lockTime: new Date(Date.now() + 30_000) });
          return;
        }
      }
    }
    result ??= { kind: 'failed' };
  }
  order.result = result;
  const postAmount = result.kind === 'complete' && !result.simulated ? BigInt(result.annualUsd) : null;
  if (postAmount !== null && order.xHandle && !order.xConsentPostId) {
    const postId = await findXOptIn(order.xHandle).catch(() => undefined);
    const stored = readOrder(current);
    // One public opt-in authorizes one mention.
    if (postId && await reserveSalaryMention(current, stored, postId)) {
      order.xConsentPostId = postId;
      current = { ...current, runnerData: JSON.stringify({ ...stored, xConsentPostId: postId }) };
    }
  }
  order.delivery = { email: 'uncertain' };
  if (result.kind === 'complete') order.delivery.x = result.simulated ? 'testMode' : 'uncertain';
  const deliveryLease = new Date(Date.now() + externalContactTimeoutMs);
  if (!await updateSalaryOrder(current, order, { lockTime: deliveryLease })) return;
  current = { ...current, lockTime: deliveryLease, runnerData: JSON.stringify(order) };

  const [email, x] = await Promise.allSettled([
    sendResult(order, result),
    postAmount !== null ? publishSalaryPost(order, postAmount) : Promise.resolve(undefined),
  ]);
  order.delivery.email = email.status === 'fulfilled' ? 'sent' : 'failed';
  if (email.status === 'rejected') console.warn('Salary result email failed for task', task.id);
  if (x.status === 'fulfilled' && x.value) {
    order.delivery.x = 'sent';
    order.delivery.postId = x.value;
  } else if (x.status === 'rejected') {
    const error = x.reason;
    if (error instanceof SalaryPostError) {
      order.delivery.x = error.code;
      console.warn('Salary X post failed for task', task.id, error.message, error.httpStatus ?? '');
    } else {
      console.warn('Salary X publication status is uncertain for task', task.id);
    }
  }
  await finish(current, order);
}

async function finish(task: Task, order: SalaryOrderData) {
  const status = salaryStatus[order.result?.kind ?? 'failed'];
  await updateSalaryOrder(task, order, { status, completedAt: new Date(), lockTime: null });
}

export function startSalaryCalculatorWorker() {
  let lastPurge = 0;
  async function run() {
    try {
      const task = await prisma.task.findFirst({
        where: { ...orderScope, OR: [
          { status: salaryStatus.queued },
          { status: salaryStatus.running, lockTime: { lte: new Date() } },
        ] },
        orderBy: { id: 'asc' },
      });
      if (task) {
        const stopKeepAlive = startApiSelfKeepAlive('salary assessment', 30_000);
        try {
          await executeOrder(task);
        } finally {
          stopKeepAlive();
        }
      }
      if (Date.now() - lastPurge > 60 * 60_000) {
        await purgeExpiredSalaryOrders();
        lastPurge = Date.now();
      }
    } catch {
      console.error('Salary calculator worker could not process the request queue');
    } finally {
      setTimeout(() => void run(), 5_000).unref();
    }
  }
  void run();
}
