import { createHash, randomBytes } from 'node:crypto';
import type { Prisma, Task } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { requiresPayment } from './input.js';

export const SALARY_CALCULATOR_RUNNER = 'SalaryCalculator';
export const orderScope = { runnerClassName: SALARY_CALCULATOR_RUNNER, isDeleted: false };
export const salaryStatus = {
  unconfirmed: 'SALARY_UNCONFIRMED',
  awaitingPayment: 'SALARY_AWAITING_PAYMENT',
  queued: 'SALARY_QUEUED',
  running: 'SALARY_RUNNING',
  complete: 'SALARY_COMPLETE',
  noRecommendation: 'SALARY_NO_RECOMMENDATION',
  failed: 'SALARY_FAILED',
} as const;

export type SalaryIdentifiers = {
  payerEmail: string;
  subjectName?: string | null;
  subjectEmail: string | null;
  githubHandle: string | null;
  orcidId: string | null;
  xHandle: string | null;
  xConsentPostId: string | null;
};

type Delivery = 'sent' | 'failed' | 'uncertain';
type XDelivery = Delivery | 'testMode' | 'notConfigured' | 'rejected';
export type SalaryOrderData = SalaryIdentifiers & {
  tokenHash: string;
  paymentRequired: boolean;
  confirmationEmail?: 'sending' | 'sent' | 'failed';
  stripeSessionId?: string;
  attempts?: number;
  result?: { kind: 'complete'; annualUsd: string; simulated?: boolean } | { kind: 'noRecommendation' | 'failed' };
  delivery?: { email: Delivery; x?: XDelivery; postId?: string };
};

const oneDay = 24 * 60 * 60_000;
const confirmationCooldownMs = 10 * 60_000;
const confirmationSendTimeoutMs = 2 * 60_000;
const retention = 30 * oneDay;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const jsonMatch = (key: string, value: string) => JSON.stringify({ [key]: value }).slice(1, -1);
export const readOrder = (task: Task): SalaryOrderData => JSON.parse(task.runnerData!);
export const isConfirmationExpired = (task: Task) => Date.now() - task.createdAt.getTime() >= oneDay;

export async function findSalaryOrder(token: string) {
  if (!/^[\w-]{43}$/.test(token)) return null;
  return prisma.task.findFirst({
    where: { ...orderScope, runnerData: { startsWith: '{' + jsonMatch('tokenHash', digest(token)) + ',' },
      createdAt: { gt: new Date(Date.now() - retention) } },
  });
}

export async function createSalaryOrder(input: SalaryIdentifiers) {
  const token = randomBytes(32).toString('base64url');
  const data: SalaryOrderData = {
    tokenHash: digest(token), ...input, paymentRequired: requiresPayment(), confirmationEmail: 'sending',
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await prisma.$transaction(async tx => {
        const now = Date.now();
        const daily = { ...orderScope, createdAt: { gte: new Date(now - oneDay) } };
        if (await tx.task.count({ where: daily }) >= 100) return { error: 'Daily request limit reached. Try again tomorrow.' };
        const payerTasks = await tx.task.findMany({
          where: { ...daily, runnerData: { contains: jsonMatch('payerEmail', data.payerEmail) } },
        });
        const payerOrders = payerTasks.map(task => ({ task, data: readOrder(task) }))
          .filter(order => order.data.payerEmail === data.payerEmail);
        // Confirmed requests and recorded SMTP successes count against the email quota.
        // Legacy unconfirmed requests have no delivery record and can be resubmitted.
        const sent = payerOrders.filter(order =>
          order.task.status !== salaryStatus.unconfirmed || order.data.confirmationEmail === 'sent');
        const recent = payerOrders.filter(order => now - order.task.createdAt.getTime() < confirmationCooldownMs);
        if (sent.length >= 3 || sent.some(order => now - order.task.createdAt.getTime() < confirmationCooldownMs)) {
          return { error: 'A confirmation email was sent recently. Check your inbox or try again later.' };
        }
        if (recent.some(order => order.data.confirmationEmail === 'sending' &&
            now - order.task.createdAt.getTime() < confirmationSendTimeoutMs)) {
          return { error: 'A confirmation email is being sent. Wait a moment before trying again.' };
        }
        if (recent.length >= 5) {
          return { error: 'Too many confirmation email attempts. Try again in 10 minutes.' };
        }
        const task = await tx.task.create({
          data: { runnerClassName: SALARY_CALCULATOR_RUNNER, status: salaryStatus.unconfirmed, runnerData: JSON.stringify(data), isNeverDeleted: true },
        });
        return { token, task };
      }, { isolationLevel: 'Serializable' });
    } catch (error) {
      if ((error as { code?: string }).code !== 'P2034' || attempt === 2) throw error;
    }
  }
  throw new Error('Could not create salary request');
}

export async function confirmSalaryOrder(task: Task, data: SalaryOrderData) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await prisma.$transaction(async tx => {
        if (data.xConsentPostId && await tx.task.findFirst({
          where: { ...orderScope, id: { not: task.id }, status: { not: salaryStatus.unconfirmed },
            runnerData: { contains: jsonMatch('xConsentPostId', data.xConsentPostId) } },
          select: { id: true },
        })) return false;

        await updateSalaryOrder(task, data, {
          status: data.paymentRequired ? salaryStatus.awaitingPayment : salaryStatus.queued,
        }, tx);
        return true;
      }, { isolationLevel: 'Serializable' });
    } catch (error) {
      if ((error as { code?: string }).code !== 'P2034' || attempt === 2) throw error;
    }
  }
  throw new Error('Could not confirm salary request');
}

export async function updateSalaryOrder(
  task: Task, data: SalaryOrderData, changes: Prisma.TaskUpdateManyMutationInput, db: Prisma.TransactionClient = prisma,
): Promise<boolean> {
  const result = await db.task.updateMany({
    where: { ...orderScope, id: task.id, status: task.status, runnerData: task.runnerData, lockTime: task.lockTime },
    data: { ...changes, runnerData: JSON.stringify(data) },
  });
  return Boolean(result.count);
}

export function findAwaitingStripeOrder(stripeSessionId: string) {
  return prisma.task.findFirst({ where: {
    ...orderScope, status: salaryStatus.awaitingPayment,
    runnerData: { contains: jsonMatch('stripeSessionId', stripeSessionId) },
  }, select: { id: true } });
}

export async function queuePaidOrder(orderId: string, stripeSessionId: string) {
  const id = Number(orderId);
  if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647 || String(id) !== orderId) return;
  const task = await prisma.task.findFirst({ where: { ...orderScope, id, status: salaryStatus.awaitingPayment } });
  if (!task) return;
  const order = readOrder(task);
  if (!order.paymentRequired || order.stripeSessionId !== stripeSessionId) return;
  await updateSalaryOrder(task, order, { status: salaryStatus.queued });
}

export async function purgeExpiredSalaryOrders() {
  await prisma.task.deleteMany({ where: {
    ...orderScope, createdAt: { lt: new Date(Date.now() - retention) },
    status: { notIn: [salaryStatus.queued, salaryStatus.running] },
  } });
}
