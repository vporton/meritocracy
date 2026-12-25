import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, test } from 'node:test';
import type { Task, User } from '@prisma/client';
import { account, modelFixture, providerFixture, reportedSource } from './fixtures.js';

process.env.OPENAI_API_KEY = 'test-placeholder';
process.env.OPEN_AI_FAKE = 'true';
const { createPrismaClient, prisma: sharedPrisma } = await import('../../src/lib/prisma.js');
const { enqueueResearchEvaluation, ResearchEvaluationJob, summarizeResearchTask, userResearchTasks } =
  await import('../../src/services/research/evaluationJob.js');
const { TaskManager } = await import('../../src/services/TaskManager.js');
const { DBLogsService } = await import('../../src/services/DBLogsService.js');
const { BanVotingService } = await import('../../src/services/BanVotingService.js');
const prisma = createPrismaClient();
const ids: number[] = [];

async function user(overrides: Partial<User> = {}) {
  const created = await prisma.user.create({
    data: { ...account, email: 'test-research-' + randomUUID() + '@example.com', ...overrides },
  });
  ids.push(created.id);
  return created;
}

async function enqueue(participant: User) {
  return prisma.task.findUniqueOrThrow({ where: { id: await enqueueResearchEvaluation(prisma, participant.id) } });
}

function worker(options: Parameters<typeof modelFixture>[0] = {}, providerOptions: Parameters<typeof providerFixture>[0] = {}) {
  const { works, requests } = providerFixture(providerOptions);
  const { model, payloads } = modelFixture(options);
  let notifications = 0;
  const job = new ResearchEvaluationJob(prisma, {
    model, works, getGdp: async () => 100_000_000_000_000, notify: async () => { notifications++; return true; },
  });
  return { job, requests, payloads, notifications: () => notifications };
}

function result(task: Task) {
  return prisma.task.findUniqueOrThrow({
    where: { id: task.id },
    include: { aiResults: { include: { sources: true } } },
  });
}

async function refresh(participant: User) {
  return prisma.user.findUniqueOrThrow({ where: { id: participant.id } });
}

afterEach(async () => {
  for (const id of ids.splice(0)) {
    await prisma.aiResult.deleteMany({ where: { task: userResearchTasks(id) } });
    await prisma.task.deleteMany({ where: userResearchTasks(id) });
    await prisma.user.delete({ where: { id } });
  }
});

after(async () => {
  await prisma.$disconnect();
  await sharedPrisma.$disconnect();
});

test('Hostile open-web evidence cannot reject an applicant or trigger account sanctions', async () => {
  const participant = await user({ evaluationBlockedTill: new Date('2030-01-01'), evaluationBlockReason: 'CRACKPOT' });
  const task = await enqueue(participant);
  const { job, notifications } = worker({ suspect: 'open', ineligible: 'open' });
  assert.equal(await job.execute(task), true);
  const updated = await refresh(participant);
  assert.equal(updated.onboarded, true);
  assert.equal(updated.shareInGDP, 0.0001);
  assert.equal(updated.evaluationBlockReason, null);
  assert.equal(updated.evaluationBlockedTill, null);
  assert.equal(updated.bannedTill, null);
  assert.equal(updated.paymentHoldStartedAt, null);
  assert.equal(notifications(), 1);
  const saved = await result(task);
  assert.equal(saved.status, 'COMPLETED');
  const data = JSON.parse(saved.runnerData!);
  assert.equal(data.openDiscarded, true);
  assert.equal(data.selection.selectedStream, 'restricted');
  assert.equal(saved.aiResults.length, 6);
  assert.equal(saved.aiResults.filter(row => row.resultKind === 'worth_restricted' && row.status === 'SUCCEEDED').length, 3);
  const web = saved.aiResults.filter(row => row.resultKind === 'worth_open' && row.status === 'DISCARDED');
  assert.equal(web.length, 3);
  assert.ok(web.every(row => row.sources.some(source => source.url === reportedSource)));
  assert.ok(data.samples.every(pair => saved.aiResults.some(row => row.customId === pair.restricted)));
});

test('A flagged open estimate cannot reduce an existing baseline or change a human voted ban', async () => {
  const bannedTill = new Date('2030-01-01');
  const participant = await user({ onboarded: true, shareInGDP: 0.0001, bannedTill });
  const task = await enqueue(participant);
  await worker({ suspect: 'open', b: 0.0008 }).job.execute(task);
  const updated = await refresh(participant);
  assert.equal(updated.shareInGDP, 0.0001);
  assert.equal(updated.onboarded, true);
  assert.equal(updated.bannedTill?.getTime(), bannedTill.getTime());
  assert.equal((await result(task)).status, 'COMPLETED');
});

test('Technical failure, empty evidence and suspected source manipulation preserve prior entitlement', async () => {
  const participant = await user({ onboarded: true, shareInGDP: 0.0002 });
  const cases = [
    { expected: 'FAILED', options: { invalid: 'restricted' as const } },
    { expected: 'FAILED', options: {}, provider: { fail: true } },
    { expected: 'NO_VERIFIED_EVIDENCE', options: {}, provider: { empty: true } },
    { expected: 'DISCARDED', options: { suspect: 'restricted' as const } },
    { expected: 'NOT_ELIGIBLE', options: { ineligible: 'restricted' as const } },
  ];
  for (const scenario of cases) {
    const task = await enqueue(participant);
    await worker(scenario.options, scenario.provider).job.execute(task);
    const saved = await result(task);
    assert.deepEqual(summarizeResearchTask(saved), { taskId: task.id, status: 'NO_RECOMMENDATION', reason: scenario.expected });
    const restricted = saved.aiResults.filter(row => row.resultKind === 'worth_restricted');
    assert.deepEqual(restricted.map(row => row.status), scenario.expected === 'FAILED' ? ['FAILED', 'FAILED'] : [scenario.expected]);
    assert.equal((await refresh(participant)).shareInGDP, 0.0002);
    assert.equal((await refresh(participant)).onboarded, true);
    await prisma.task.update({ where: { id: task.id }, data: { completedAt: new Date(0) } });
  }
  const retry = await enqueue(participant);
  await worker({ fail: 'open' }).job.execute(retry);
  assert.equal((await refresh(participant)).shareInGDP, 0.0001);
  const saved = await result(retry);
  assert.equal(JSON.parse(saved.runnerData!).selection.selectedStream, 'restricted');
});

test('Reevaluation uses historical A and B samples independently for the same participant snapshot', async () => {
  const participant = await user();
  const first = await enqueue(participant);
  await worker({ b: 0.00015 }).job.execute(first);
  assert.equal((await refresh(participant)).shareInGDP, 0.00015);
  await prisma.task.update({ where: { id: first.id }, data: { completedAt: new Date(0) } });
  const next = await enqueue(participant);
  await worker({ a: 0.0003, b: 0.00005 }).job.execute(next);
  const saved = await result(next);
  assert.equal(saved.aiResults.length, 2);
  const selection = JSON.parse(saved.runnerData!).selection;
  assert.equal(selection.restrictedWorth, 0.0001);
  assert.equal(selection.openWorth, 0.00015);
  assert.equal((await refresh(participant)).shareInGDP, 0.00015);
});

test('An expired claim can be retried once and duplicate jobs cannot both apply', async () => {
  const participant = await user();
  const [first, second] = await Promise.all([enqueue(participant), enqueue(participant)]);
  assert.equal(first.id, second.id);
  const stored = await prisma.task.update({
    where: { id: first.id }, data: {
      status: 'INITIATED', lockTime: new Date(0), runnerData: JSON.stringify({ userId: participant.id, attempt: 1 }),
    },
  });
  const { job, notifications } = worker();
  const results = await Promise.all([job.execute(stored), job.execute(stored)]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(JSON.parse((await result(stored)).runnerData!).attempt, 2);
  assert.equal((await result(stored)).aiResults.length, 6);
  assert.equal(notifications(), 1);
});

test('An explicitly cancelled job or a changed authenticated connection cannot apply a stale score', async () => {
  for (const cancel of [true, false]) {
    const participant = await user();
    const task = await enqueue(participant);
    let interrupted = false;
    const { job } = worker({ beforeResponse: async () => {
      if (interrupted) return;
      interrupted = true;
      if (cancel) await prisma.task.update({ where: { id: task.id }, data: { status: 'CANCELLED' } });
      else await prisma.user.update({ where: { id: participant.id }, data: { githubHandle: null, githubAccountId: null } });
    } });
    assert.equal(await job.execute(task), !cancel);
    const saved = await result(task);
    assert.equal(saved.status, cancel ? 'CANCELLED' : 'COMPLETED');
    assert.equal(saved.aiResults.length, cancel ? 0 : 6);
    assert.equal((await refresh(participant)).shareInGDP, null);
    assert.equal((await refresh(participant)).onboarded, false);
    if (!cancel) assert.equal(summarizeResearchTask(saved)?.reason, 'ACCOUNT_SNAPSHOT_CHANGED');
    // Release the shared fixture identities for the next scenario.
    await prisma.user.update({ where: { id: participant.id }, data: { githubHandle: null, githubAccountId: null, orcidId: null } });
  }
});

test('The normal scheduler supports fake mode and records two streams without external requests', async () => {
  const participant = await user({ githubHandle: null, githubAccountId: null, orcidId: null });
  const task = await enqueue(participant);
  const summary = await new TaskManager(prisma).runAllPendingTasks(task.id);
  assert.equal(summary.executed, 1);
  const saved = await result(task);
  assert.equal(saved.aiResults.length, 6);
  assert.ok(saved.aiResults.every(row => (row.result as { fake: boolean }).fake));
  assert.equal((await refresh(participant)).shareInGDP, 0.001);
});

test('The recovery worker automatically resumes an expired evaluation lease', async () => {
  const participant = await user({ githubHandle: null, githubAccountId: null, orcidId: null });
  const task = await enqueue(participant);
  await prisma.task.update({
    where: { id: task.id },
    data: {
      status: 'INITIATED',
      lockTime: new Date(0),
      runnerData: JSON.stringify({ userId: participant.id, attempt: 1 }),
    },
  });
  const manager = new TaskManager(prisma);
  assert.equal(await manager.recoverResearchEvaluation(), true);
  assert.equal(summarizeResearchTask(await result(task))?.status, 'APPLIED');
  assert.equal((await refresh(participant)).shareInGDP, 0.001);
  assert.equal(await manager.recoverResearchEvaluation(), false);
});

test('A temporary restricted failure retries automatically and applies a verified recommendation', async () => {
  const participant = await user({ onboarded: true, shareInGDP: 0.00002 });
  const task = await enqueue(participant);
  const { job } = worker({ transientRestrictedFailure: true, suspect: 'open' });
  assert.equal(await job.execute(task), true);
  const saved = await result(task);
  assert.equal(summarizeResearchTask(saved)?.status, 'APPLIED');
  assert.equal((await refresh(participant)).shareInGDP, 0.0001);
  assert.equal(saved.aiResults.filter(row => row.resultKind === 'worth_restricted' && row.status === 'FAILED').length, 1);
  assert.equal(saved.aiResults.filter(row => row.resultKind === 'worth_open').length, 3);
  assert.equal(saved.aiResults.length, 7);
});

test('A fresh reevaluation updates the share and appears in signed-in Logs and the public audit', async () => {
  const participant = await user({ onboarded: true, shareInGDP: 0.00002 });
  const other = await user({ orcidId: null, githubHandle: null, githubAccountId: null });
  const otherTask = await enqueue(other);
  await worker({ fake: true }).job.execute(otherTask);

  const task = await enqueue(participant);
  await worker({ b: 0.00015 }).job.execute(task);
  assert.equal((await refresh(participant)).shareInGDP, 0.00015);
  assert.equal(await enqueueResearchEvaluation(prisma, participant.id), task.id);

  const forced = await enqueueResearchEvaluation(prisma, participant.id, { force: true });
  assert.notEqual(forced, task.id);
  assert.equal(await enqueueResearchEvaluation(prisma, participant.id, { force: true }), forced);

  const logs = await new DBLogsService(prisma).getUserLogs(participant.id, { type: 'openai', startDate: task.createdAt });
  assert.equal(logs.length, 6);
  assert.ok(logs.every(log => log.userId === participant.id && log.taskId === task.id));
  assert.deepEqual(new Set(logs.map(log => log.action)), new Set(['Restricted research assessment', 'Open-web research assessment']));
  assert.ok(logs.some(log => log.details.sources.length > 0));

  const audit = await BanVotingService.getUserAssessments(participant.id);
  const applied = audit.find(assessment => assessment.isApplied);
  assert.equal(applied?.worthValues.find(value => value.key === 'overall').fractionOfGDP, 0.00015);
  assert.equal(applied?.timestamp.getTime(), (await result(task)).completedAt?.getTime());
});

test('An evaluation without a recommendation has a dated audit entry without publishing flagged findings or changing the share', async () => {
  const participant = await user({ onboarded: true, shareInGDP: 0.00002 });
  const task = await enqueue(participant);
  await worker({ suspect: 'open' }, { empty: true }).job.execute(task);
  assert.equal((await refresh(participant)).shareInGDP, 0.00002);

  const logs = await new DBLogsService(prisma).getUserLogs(participant.id, { type: 'openai' });
  assert.deepEqual(new Set(logs.map(log => log.status)), new Set(['no_verified_evidence', 'discarded']));

  const audit = await BanVotingService.getUserAssessments(participant.id);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].isNoRecommendation, true);
  assert.match(audit[0].text, /^No eligible public works/);
  assert.equal(audit[0].timestamp.getTime(), (await result(task)).completedAt?.getTime());
  assert.deepEqual(audit[0].sources, []);
  assert.equal(audit[0].worthValues, undefined);
});

test('Completed historical evaluations show a final outcome instead of a pending approval', async () => {
  const participant = await user();
  const task = await enqueue(participant);
  const oldTask = await prisma.task.update({
    where: { id: task.id },
    data: {
      status: 'COMPLETED',
      completedAt: new Date(),
      runnerData: JSON.stringify({
        userId: participant.id, attempt: 1, disposition: 'REVIEW_REQUIRED', reviewReason: 'NO_VERIFIED_EVIDENCE',
      }),
    },
  });
  await prisma.aiResult.create({
    data: {
      taskId: task.id, customId: randomUUID(), resultKind: 'worth_open', status: 'REVIEW_REQUIRED',
      result: { disposition: 'REVIEW_REQUIRED' },
    },
  });
  assert.deepEqual(summarizeResearchTask(oldTask), { taskId: task.id, status: 'NO_RECOMMENDATION', reason: 'NO_VERIFIED_EVIDENCE' });
  const audit = await BanVotingService.getUserAssessments(participant.id);
  assert.equal(audit[0].isNoRecommendation, true);
  assert.equal(audit[0].isPending, undefined);
  assert.equal(audit[0].text, 'No explanation was recorded for this evaluation.');
  const [log] = await new DBLogsService(prisma).getUserLogs(participant.id, { type: 'openai' });
  assert.equal(log.status, 'discarded');
  assert.equal(log.details.result.disposition, 'DISCARDED');
});

test('The public audit uses the latest restricted explanation after a retry and redacts the participant email', async () => {
  const participant = await user({ email: 'research-owner@example.com' });
  const task = await enqueue(participant);
  await worker({ invalid: 'restricted', suspect: 'open' }).job.execute(task);
  const restricted = (await result(task)).aiResults
    .filter(row => row.resultKind === 'worth_restricted')
    .sort((a, b) => b.id - a.id);
  assert.equal(restricted.length, 2);
  await prisma.aiResult.update({
    where: { id: restricted[0].id },
    data: { result: { explanation: 'The second restricted request failed for research-owner@example.com.' } },
  });

  const [entry] = await BanVotingService.getUserAssessments(participant.id);
  assert.match(entry.text, /^The second restricted request failed/);
  assert.ok(!entry.text.includes('research-owner@example.com'));
  assert.deepEqual(entry.sources, []);
});
