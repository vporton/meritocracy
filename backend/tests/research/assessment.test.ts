import { parseReviewUrls, readReviews } from '../../src/services/research/reviews.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ResponseInput, ResponseOutputItem } from 'openai/resources/responses/responses';
import { AssessmentModel, makeRun, MAX_RESEARCH_TURNS, selectAssessment } from '../../src/services/research/assessment.js';
import { evidenceUrl, publicAddress, readDoiText, type EvidenceHttp } from '../../src/services/research/publicEvidenceHttp.js';
import { account, date, modelFixture, positiveSource, providerFixture, reportedSource, score } from './fixtures.js';

const signal = new AbortController().signal;
const gdp = 100_000_000_000_000;

test('Fresh restricted tool context reads only model-selected works; open research can improve the score', async () => {
  const { works, requests } = providerFixture();
  const manifest = await works.snapshot(account, signal);
  assert.equal(manifest.length, 3);
  assert.equal(requests.length, 3); // No work documents preloaded.
  const { model, payloads } = modelFixture();
  // Run B first to ensure its search results already exist when A starts.
  const open = await model.open({ name: 'Participant' }, gdp, date, signal);
  const restricted = await model.restricted(works.scope(manifest, signal), { orcidId: account.orcidId, githubHandle: null }, gdp, date, signal);
  const selected = selectAssessment([{ restricted, open }], []);

  assert.equal(selected?.restrictedWorth, 0.0001);
  assert.equal(selected?.openWorth, 0.00015);
  assert.equal(selected?.selectedStream, 'open');
  assert.equal(selected?.selected.worthAsFractionOfGDP, 0.00015);
  assert.deepEqual(open.sources, [positiveSource]);
  assert.ok(restricted.sources.some(url => url.startsWith('https://doi.org/')));
  assert.ok(restricted.sources.some(url => url.endsWith('/README.md')));
  assert.ok(!requests.some(request => /work\/2|work\/3|unrelated/.test(request.url)));
  assert.ok(!requests.some(request => /git\/blobs|doi.org|publisher.example/.test(request.url) && request.token));

  const calls = payloads.filter(payload => payload.tools?.[0]?.type === 'function');
  assert.equal(calls.length, 5);
  for (const [step, payload] of calls.entries()) {
    assert.deepEqual(payload.tools?.map(tool => tool.type), ['function', 'function']);
    assert.deepEqual(payload.include, ['reasoning.encrypted_content']);
    assert.equal(payload.store, false);
    assert.equal(payload.previous_response_id, undefined);
    assert.equal(payload.conversation, undefined);
    const input = payload.input as ResponseInput;
    const reasoning = input.filter(item => item.type === 'reasoning');
    const outputs = input.filter(item => item.type === 'function_call_output');
    const functions = input.filter(item => item.type === 'function_call');
    assert.equal(reasoning.length, step);
    assert.deepEqual(outputs.map(item => item.call_id), functions.map(item => item.call_id));
    assert.ok(!JSON.stringify(payload).includes(positiveSource));
    assert.ok(!JSON.stringify(payload).includes('github-test-token'));
    assert.ok(!JSON.stringify(payload).includes('orcid-test-token'));
  }
  for (const payload of payloads.filter(payload => payload.tools?.[0]?.type === 'web_search')) {
    assert.equal((payload.input as ResponseInput).length, 1);
    assert.equal(payload.previous_response_id, undefined);
    assert.equal(payload.conversation, undefined);
  }
});

test('An unavailable literature index does not discard evidence from an exact public ORCID work', async () => {
  const { works } = providerFixture({ pmcUnavailable: true });
  const manifest = await works.snapshot(account, signal);
  const { model } = modelFixture();
  const result = await model.restricted(works.scope(manifest, signal), account, gdp, date, signal);
  assert.equal(result.status, 'VALID');
  assert.ok(result.sources.includes('https://doi.org/10.4040/example'));
});

test('Restricted research continues after a premature result and a linked work without text', async () => {
  const { works, requests } = providerFixture({ firstPaperUnreadable: true });
  const manifest = await works.snapshot({ ...account, githubHandle: null, githubAccountId: null }, signal);
  const scope = works.scope(manifest, signal);
  let turn = 0;
  const model = new AssessmentModel(async payload => {
    const step = turn++;
    const reply = (item: ResponseOutputItem) => ({
      id: 'reply-' + step, status: 'completed' as const, output: [item],
    });
    const call = (name: string, args: object) => reply({
      type: 'function_call', call_id: 'call-' + step, name, arguments: JSON.stringify(args),
    });
    const message = (value: object) => reply({
      type: 'message', id: 'msg-' + step, status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: JSON.stringify(value), annotations: [] }],
    });

    if (step === 0) return call('search_verified_works', { query: '', offset: 0 });
    if (step === 1) return message(score(0, false));
    const input = payload.input as ResponseInput;
    if (step === 2 || step === 3) {
      assert.deepEqual(payload.tool_choice, { type: 'function', name: 'read_verified_work' });
      const hints = input.findLast(item => 'role' in item && item.role === 'user' &&
        typeof item.content === 'string' && item.content.includes('unread_works'));
      assert.ok(hints && 'content' in hints && typeof hints.content === 'string');
      const options = JSON.parse(hints.content).unread_works as { work_id: string; title: string; abstract_available?: boolean }[];
      assert.equal(options.length, step === 2 ? 2 : 1);
      assert.equal(options[0].abstract_available, true);
      const chosen = step === 2 ? options.find(work => work.title === 'Selected paper')! : options[0];
      return call('read_verified_work', { work_id: chosen.work_id, path: null, offset: 0 });
    }
    if (step === 4) return message(score(0.0001));
    return message({ concern: false, why: 'The linked publication contains substantive evidence.' });
  }, { model: 'mock', reasoning: null, webCalls: 1, fake: false });

  const restricted = await model.restricted(scope, account, gdp, date, signal);
  assert.equal(restricted.status, 'VALID');
  assert.equal(restricted.assessment?.worthAsFractionOfGDP, 0.0001);
  assert.ok(requests.some(request => request.url.includes('/work/1')));
  assert.ok(requests.some(request => request.url.includes('/work/2')));
  assert.deepEqual(restricted.sources, ['https://doi.org/10.4040/example']);
});

test('The restricted run reports unreadable evidence after checking the last linked work', async () => {
  const { works } = providerFixture({ firstPaperUnreadable: true });
  const manifest = (await works.snapshot(account, signal)).filter(work => work.title === 'Selected paper');
  const scope = works.scope(manifest, signal);
  const { works: [work] } = await scope.dispatch('search_verified_works', '{"query":"","offset":0}') as {
    works: { work_id: string }[];
  };
  let calls = 0;
  const model = new AssessmentModel(async () => ({
    id: 'reply-' + ++calls, status: 'completed', output: [{
      type: 'function_call', call_id: 'read-' + calls, name: 'read_verified_work',
      arguments: JSON.stringify({ work_id: work.work_id, path: null, offset: 0 }),
    }],
  }), { model: 'mock', reasoning: null, webCalls: 1, fake: false });
  const restricted = await model.restricted(scope, account, gdp, date, signal);
  assert.equal(restricted.status, 'NO_VERIFIED_EVIDENCE');
  assert.equal(calls, 1);
  assert.match(restricted.explanation ?? '', /linked works were checked/);
});

test('A long ORCID list cannot hide GitHub or end the assessment after a provisional rejection', async () => {
  const { works } = providerFixture({ extraOrcidWorks: 16 });
  const scope = works.scope(await works.snapshot(account, signal), signal);

  let turn = 0;
  let repoId: string;
  const model = new AssessmentModel(async payload => {
    const step = turn++;
    const input = payload.input as ResponseInput;
    const reply = (item: ResponseOutputItem) => ({ id: 'reply-' + step, status: 'completed' as const, output: [item] });
    const call = (name: string, args: object) => reply({
      type: 'function_call', call_id: 'call-' + step, name, arguments: JSON.stringify(args),
    });
    const message = (value: object) => reply({
      type: 'message', id: 'msg-' + step, status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: JSON.stringify(value), annotations: [] }],
    });
    if (step === 0) return call('search_verified_works', { query: '', offset: 0 });
    if (step === 1) {
      const output = input.find(item => item.type === 'function_call_output');
      assert.ok(typeof output?.output === 'string');
      const { works: firstPage, next_offset } = JSON.parse(output.output) as {
        works: { work_id: string; provider: string; title: string }[]; next_offset: number | null;
      };
      const paper = firstPage.find(work => work.title === 'Selected paper');
      const repo = firstPage.find(work => work.provider === 'github');
      assert.ok(next_offset && paper && repo);
      repoId = repo.work_id;
      return call('read_verified_work', { work_id: paper.work_id, path: null, offset: 0 });
    }
    if (step === 2) return message({ ...score(0, false), failureCategory: 'NOT_ACTIVE_OR_WRITER' });
    if (step === 3 || step === 4) {
      assert.deepEqual(payload.tool_choice, { type: 'function', name: 'read_verified_work' });
      const hint = input.at(-1);
      assert.ok(hint && 'content' in hint && typeof hint.content === 'string');
      assert.equal(JSON.parse(hint.content).unread_works[0].work_id, repoId);
      return call('read_verified_work', { work_id: repoId, path: step === 3 ? null : 'README.md', offset: 0 });
    }
    if (step === 5) return message(score(0.0001));
    return message({ concern: false, why: 'The linked repository contains substantive evidence.' });
  }, { model: 'mock', reasoning: null, webCalls: 1, fake: false });

  const restricted = await model.restricted(scope, account, gdp, date, signal);
  assert.equal(restricted.status, 'VALID');
  assert.equal(restricted.assessment?.isActiveScientistOrFOSSDev, true);
  assert.ok(restricted.sources.some(url => url.endsWith('/README.md')));
});

test('Snapshots cannot be extended with a URL, another run’s ID, symlinks or unlisted paths', async () => {
  const { works, requests } = providerFixture();
  const manifest = await works.snapshot(account, signal);
  const scope = works.scope(manifest, signal);
  const read = (work_id: string, path: string | null, offset = 0) =>
    scope.dispatch('read_verified_work', JSON.stringify({ work_id, path, offset }));
  const { works: results } = await scope.dispatch('search_verified_works', '{"query":"research","offset":0}') as {
    works: { work_id: string }[];
  };
  const id = results[0].work_id;
  assert.deepEqual(await works.scope(manifest, signal).dispatch('read_verified_work',
    JSON.stringify({ work_id: id, path: 'README.md', offset: 0 })), { error: 'OUTSIDE_MANIFEST' });
  assert.deepEqual(await read('https://publisher.example/a', null), { error: 'INVALID_ARGUMENTS' });
  assert.deepEqual(await read(id, '../README.md'), { error: 'OUTSIDE_MANIFEST' });
  assert.deepEqual(await read(id, 'https://unrelated.example/README.md'), { error: 'OUTSIDE_MANIFEST' });
  assert.deepEqual(await read(id, 'a/%2e%2e/README.md'), { error: 'OUTSIDE_MANIFEST' });
  assert.deepEqual(await scope.dispatch('read_verified_work', JSON.stringify({ work_id: id, path: null, offset: 0, url: 'https://unrelated.example/' })),
    { error: 'INVALID_ARGUMENTS' });
  assert.deepEqual(await read(id, null), { paths: ['README.md'], next_offset: null });
  for (const path of ['.env.txt', 'symlink.md', 'submodule/main.ts', 'missing.txt']) {
    assert.deepEqual(await read(id, path), { error: 'OUTSIDE_MANIFEST' });
  }
  const first = await read(id, 'README.md') as { text: string; next_offset: number };
  const second = await read(id, 'README.md', first.next_offset) as { text: string; next_offset: number | null };
  assert.equal(first.text.length, first.next_offset);
  assert.equal(second.next_offset, null);
  assert.equal(requests.filter(request => request.url.includes('/git/blobs/')).length, 1);
});

test('Exact DOI resolver rejects unsafe and unrelated destinations before following them', async () => {
  const doi = 'https://doi.org/10.4040/paper';
  const registered = 'https://publisher.example/articles/paper';
  for (const location of [
    'https://publisher.example/articles/different', 'https://127.0.0.1/private',
    'https://publisher.example/articles/%2E%2E/paper', 'https://publisher.example:8443/articles/paper',
    'https://user:password@publisher.example/articles/paper', 'http://publisher.example/articles/paper',
    'https://publisher.example/articles/paper?redirect=https://another.example',
  ]) {
    const requested: string[] = [];
    const http: EvidenceHttp = async url => {
      requested.push(url);
      return { status: 302, type: '', text: '', location };
    };
    await assert.rejects(readDoiText(http, doi, [registered], signal), /UNSAFE_DESTINATION/);
    assert.deepEqual(requested, [doi]);
  }
  for (const hostname of ['metadata.internal', '10.0.0.1', '2130706433', '[::1]']) {
    assert.throws(() => evidenceUrl('https://' + hostname + '/paper'), /UNSAFE_DESTINATION/);
  }
  for (const ip of ['127.0.0.1', '10.0.0.2', '169.254.169.254', '100.64.0.24', '192.168.5.20', '::ffff:192.168.1.20']) {
    assert.throws(() => publicAddress(['8.8.8.8', ip]), /UNSAFE_DESTINATION/);
  }
  assert.equal(publicAddress(['8.8.8.8']), '8.8.8.8');
});

test('An impersonating web source and an open CRACKPOT result leave the baseline usable', async () => {
  const { works } = providerFixture();
  const { model } = modelFixture({ suspect: 'open', ineligible: 'open' });
  const open = await model.open({ name: 'Same name as external publisher' }, gdp, date, signal);
  const restricted = await model.restricted(works.scope(await works.snapshot(account, signal), signal), account, gdp, date, signal);
  assert.equal(open.assessment?.worthAsFractionOfGDP, 0);
  assert.equal(open.status, 'DISCARDED');
  assert.deepEqual(open.sources, [reportedSource]);
  assert.equal(selectAssessment([{ restricted, open }], [])?.selected.worthAsFractionOfGDP, 0.0001);
});

test('Invalid scores and component totals are rejected; a tie selects all of A', () => {
  const baseline = { ...makeRun('restricted', 'VALID'), assessment: score(0.0001) };
  const open = { ...makeRun('open', 'VALID'), assessment: score(0.0001) };
  for (const invalid of [
    { ...score(0.1), worthAsFractionOfGDP: Infinity },
    { ...score(0.1), worthAsFractionOfGDP: NaN },
    { ...score(0.1), worthAsFractionOfGDP: -0.1 },
    { ...score(0.1), worthAsFractionOfGDP: 1.1 },
    { ...score(0.1), worthAsFractionOfGDP: 0.2 },
    { ...score(0.1), worthAsScientistFractionOfGDP: -0.01 },
    { ...score(0.1), worthAsFractionOfGDP: '0.1' },
  ]) {
    assert.equal(selectAssessment([{ restricted: baseline, open: { ...open, assessment: invalid as never } }], [])?.selectedId, baseline.id);
    assert.equal(selectAssessment([{ restricted: { ...baseline, assessment: invalid as never }, open }], []), undefined);
  }
  const tie = { ...open, assessment: { ...open.assessment, worthAsScientistFractionOfGDP: 0.0001,
    worthAsFossDevFractionOfGDP: 0, worthAsScienceMarketerFractionOfGDP: 0 } };
  const selected = selectAssessment([{ restricted: baseline, open: tie }], []);
  assert.equal(selected?.selectedId, baseline.id);
  assert.deepEqual(selected?.selected, baseline.assessment);
});

test('Aggregate source streams independently; absent current A holds the recommendation', () => {
  const pair = (a: number, b: number) => ({
    restricted: { ...makeRun('restricted', 'VALID'), assessment: score(a) },
    open: { ...makeRun('open', 'VALID'), assessment: score(b) },
  });
  const current = pair(0.0001, 0.0008);
  const older = pair(0.0007, 0.0001);
  const oldest = pair(0.0002, 0.0001);
  const selected = selectAssessment([current], [older, oldest]);
  assert.equal(selected?.restrictedWorth, 0.0002);
  assert.equal(selected?.openWorth, 0.0001);
  assert.equal(selected?.selectedId, oldest.restricted.id);
  assert.equal(selectAssessment([{ ...current, restricted: makeRun('restricted', 'FAILED') }], [older, oldest]), undefined);
  assert.equal(selectAssessment([{ ...current, open: makeRun('open', 'FAILED') }], [])?.selectedId, current.restricted.id);
});

test('Time limits, failed integrity checks, and tool budgets fail closed', async () => {
  const { works } = providerFixture();
  const manifest = await works.snapshot(account, signal);
  const { model } = modelFixture({ suspect: 'restricted', fail: 'open' });
  assert.equal((await model.restricted(works.scope(manifest, signal), account, gdp, date, signal)).status, 'DISCARDED');
  assert.equal((await model.open({}, gdp, date, signal)).status, 'FAILED');
  const aborted = AbortSignal.abort();
  assert.match((await model.restricted(works.scope(manifest, aborted), account, gdp, date, aborted)).explanation ?? '', /timed out/);
  let count = 0;
  const endless = new AssessmentModel(async () => ({
    id: 'reply-' + ++count, status: 'completed', output: [{
      type: 'function_call', call_id: String(count), name: 'search_verified_works', arguments: '{"query":"","offset":0}',
    }],
  }), { model: 'mock', reasoning: null, webCalls: 1, fake: false });
  assert.match((await endless.restricted(works.scope(manifest, signal), account, gdp, date, signal)).explanation ?? '', /budget/);
  assert.equal(count, MAX_RESEARCH_TURNS - 1);
});

test('The last research turn scores evidence already read before the tool budget expires', async () => {
  const { works } = providerFixture();
  const scope = works.scope(await works.snapshot(account, signal), signal);
  const { works: [work] } = await scope.dispatch('search_verified_works', '{"query":"","offset":0}') as {
    works: { work_id: string }[];
  };
  let calls = 0;
  const model = new AssessmentModel(async payload => {
    const step = calls++;
    let item: ResponseOutputItem;
    if (step >= MAX_RESEARCH_TURNS - 1) {
      assert.deepEqual(payload.tools, []);
      const result = step === MAX_RESEARCH_TURNS - 1
        ? score(0.0001) : { concern: false, why: 'The publication supports the score.' };
      item = {
        type: 'message', id: 'msg-' + step, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: JSON.stringify(result), annotations: [] }],
      };
    } else {
      item = {
        type: 'function_call', call_id: 'call-' + step,
        name: step === 0 ? 'read_verified_work' : 'search_verified_works',
        arguments: JSON.stringify(step === 0 ? { work_id: work.work_id, path: null, offset: 0 } : { query: '', offset: 0 }),
      };
    }
    return { id: 'reply-' + step, status: 'completed' as const, output: [item] };
  }, { model: 'mock', reasoning: null, webCalls: 1, fake: false });
  const restricted = await model.restricted(scope, account, gdp, date, signal);
  assert.equal(restricted.status, 'VALID');
  assert.equal(calls, MAX_RESEARCH_TURNS + 1); // The final integrity check is separate.
});

test('Fake mode exercises selection without provider or Responses API requests', async () => {
  const { works, requests } = providerFixture({ fail: true });
  const { model, payloads } = modelFixture({ fake: true });
  const restricted = await model.restricted(works.scope([], signal), account, null, date, signal);
  const open = await model.open({}, null, date, signal);
  assert.equal(selectAssessment([{ restricted, open }], [])?.selectedStream, 'restricted');
  assert.equal(requests.length, 0);
  assert.equal(payloads.length, 0);
});

test('Submitted reviews support removal, deduplication and bounded public links', async () => {
  const url = 'https://reviews.example/article';
  assert.deepEqual(parseReviewUrls([]), []);
  const urls = Array.from({ length: 25 }, (_, index) => url + index);
  assert.deepEqual(parseReviewUrls(urls), urls);
  const reviews = await readReviews(urls, async () => ({ status: 200, type: 'text/plain', text: 'Review' }));
  assert.deepEqual(reviews.map(review => review.url), urls);
  assert.deepEqual(parseReviewUrls([url, ' ' + url]), [url]);
  for (const bad of [[1], [null], ['http://reviews.example'], ['https://127.0.0.1']]) {
    assert.throws(() => parseReviewUrls(bad));
  }
  const fetched: string[] = [];
  const pages = await readReviews([url], async (target, options) => {
    fetched.push(target);
    assert.equal(options.token, undefined);
    if (target.endsWith('/missing')) throw new Error('Unavailable');
    return { status: 200, type: 'text/html', text: target === url
      ? 'Review <a href="https://localhost/">private</a><a href="/source">source</a><a href="/missing">missing</a><a href="/extra">extra</a>'
      : 'Source <a href="/nested">nested</a>' };
  });
  assert.deepEqual(fetched, [url, 'https://reviews.example/source', 'https://reviews.example/missing']);
  assert.equal(pages.length, 2);
  assert.equal(pages[1].linkedFrom, url);
});

test('Optional reviews are isolated from tools and can only increase a valid baseline', async () => {
  const reviews = [{ url: 'https://reviews.example/article', text: 'Independent analysis' }];
  for (const [reviewScore, suspectReview, expected] of [
    [0.0002, false, 0.0002], [0.00001, false, 0.0001], [0.0002, true, 0.0001],
  ] as const) {
    const { works } = providerFixture();
    const { model, payloads } = modelFixture({ reviewScore, suspectReview });
    const scope = works.scope(await works.snapshot(account, signal), signal);
    const run = await model.restricted(scope, account, gdp, date, signal, reviews);
    assert.equal(run.status, 'VALID');
    assert.equal(run.assessment?.worthAsFractionOfGDP, expected);
    assert.equal(run.sources.includes(reviews[0].url), expected > 0.0001);
    const calls = payloads.filter(p => JSON.stringify(p.input).includes(reviews[0].url));
    assert.equal(calls.length, suspectReview ? 1 : 2);
    assert.ok(calls.every(p => p.tool_choice === 'none'));
  }
});
