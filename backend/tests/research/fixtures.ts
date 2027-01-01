import assert from 'node:assert/strict';
import type { ResponseInput, ResponseOutputItem } from 'openai/resources/responses/responses';
import { AssessmentModel, type Assessment, type Respond } from '../../src/services/research/assessment.js';
import { VerifiedWorks } from '../../src/services/research/verifiedWorks.js';
import type { EvidenceHttp } from '../../src/services/research/publicEvidenceHttp.js';

export const orcid = '0000-0002-9227-8514';
export const account = { orcidId: orcid, githubHandle: 'old-login', githubAccountId: '42' };
export const date = '2026-11-30T12:00:00Z';
export const positiveSource = 'https://journal.example/independent-review';
export const reportedSource = 'https://elsewhere.example/blog';
const commit = 'c'.repeat(40);
const tree = 'a'.repeat(40);
const blob = 'b'.repeat(40);
const fileText = '# Research tool\n' + 'Reproducible code and test results.\n'.repeat(125);
const registeredArticle = 'https://publisher.example/articles/example';
const recordBase = 'https://pub.orcid.org/v3.0/' + orcid;
const repoBase = 'https://api.github.com/repos/current-login/research';
const doiId = '10.4040/example';
const unreadableDoi = '10.4040/unreadable';
const doi = 'https://doi.org/' + doiId;

const entry = (title: string, id: number, workDoi = doiId) => ({
  title: { title: { value: title } }, visibility: 'public', 'put-code': id,
  'external-ids': { 'external-id': [{ 'external-id-type': 'doi', 'external-id-value': workDoi, 'external-id-relationship': 'self' }] },
});
const owned = { id: 30, owner: { id: 42 }, name: 'research', private: false, fork: false, visibility: 'public', license: { spdx_id: 'MIT' } };
const json = (value: unknown) => ({ status: 200, type: 'application/json', text: JSON.stringify(value) });

export function providerFixture(options: {
  empty?: boolean; fail?: boolean; pmcUnavailable?: boolean; firstPaperUnreadable?: boolean; extraOrcidWorks?: number;
} = {}) {
  const requests: { url: string; token?: string }[] = [];
  const firstPaper = entry('Selected paper', 1, options.firstPaperUnreadable ? unreadableDoi : doiId);
  const secondPaper = entry('Unselected paper', 2);
  const http: EvidenceHttp = async (url, { token }) => {
    requests.push({ url, token });
    if (options.fail) throw new Error('Test provider timeout');
    if (url === recordBase + '/works') return json({ group: options.empty ? [] : [
      { 'work-summary': [firstPaper] },
      { 'work-summary': [secondPaper] },
      { 'work-summary': [{ ...entry('Restricted visibility', 3), visibility: 'limited' }] },
      ...Array.from({ length: options.extraOrcidWorks ?? 0 }, (_, index) =>
        ({ 'work-summary': [entry('Additional work ' + index, index + 4)] })),
    ] });
    if (url === recordBase + '/work/1') return json({ ...firstPaper, url: { value: 'https://unrelated.example/other-paper' } });
    if (url === recordBase + '/work/2') return json(secondPaper);
    if (url === 'https://api.crossref.org/works/' + unreadableDoi) return { status: 404, type: 'text/plain', text: '' };
    if (url === 'https://api.crossref.org/works/' + doiId) return json({ message: {
      DOI: doiId, abstract: 'A verified academic abstract.', author: [{ ORCID: 'https://orcid.org/' + orcid }],
      resource: { primary: { URL: registeredArticle } },
    } });
    if (url.startsWith('https://www.ebi.ac.uk/europepmc/webservices/rest/search?')) {
      if (options.pmcUnavailable) throw new Error('Europe PMC timed out');
      return json({ resultList: { result: [] } });
    }
    if (url === doi) return { status: 302, type: '', text: '', location: registeredArticle };
    if (url === registeredArticle) return { status: 200, type: 'text/html', text: '<article>Article evidence <a href="https://unrelated.example">citation</a></article>' };
    if (url === 'https://api.github.com/user/42') return json({ id: 42, login: 'current-login' });
    if (url.startsWith('https://api.github.com/users/current-login/repos?')) return json(options.empty ? [] : [
      owned, { ...owned, owner: { id: 57 }, name: 'someone-else' },
      { ...owned, private: true, name: 'private' }, { ...owned, fork: true, name: 'fork' },
    ]);
    if (url === repoBase) return json({ ...owned, size: fileText.length });
    if (url === repoBase + '/commits?per_page=1') return json([{ sha: commit, commit: { tree: { sha: tree } } }]);
    if (url === repoBase + '/git/trees/' + tree + '?recursive=1') return json({
      sha: tree, tree: [
        { path: 'README.md', type: 'blob', mode: '100644', sha: blob, size: fileText.length },
        { path: 'symlink.md', type: 'blob', mode: '120000', sha: blob, size: fileText.length },
        { path: '.env.txt', type: 'blob', mode: '100644', sha: blob, size: fileText.length },
      ],
    });
    if (url === repoBase + '/git/blobs/' + blob) return json({
      sha: blob, size: fileText.length, encoding: 'base64', content: Buffer.from(fileText).toString('base64'),
    });
    throw new Error('Unexpected provider URL ' + url);
  };
  return { works: new VerifiedWorks({ orcidSandbox: false, githubToken: 'github-test-token', orcidToken: 'orcid-test-token' }, http), requests };
}

export function score(total: number, eligible = true): Assessment {
  return {
    isActiveScientistOrFOSSDev: eligible, failureCategory: eligible ? 'NONE' : 'CRACKPOT',
    worthAsScientistFractionOfGDP: total / 2, worthAsFossDevFractionOfGDP: total / 4,
    worthAsScienceMarketerFractionOfGDP: total / 4, worthAsFractionOfGDP: total,
    why: eligible ? 'Attributable research.' : 'External material makes an unverified claim.',
  };
}

const message = (payload: object): ResponseOutputItem => ({
  type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text: JSON.stringify(payload), annotations: [] }],
});
const web = (url: string): ResponseOutputItem => ({
  type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'open_page', url },
});

function tool(name: string, args: object, index: number): ResponseOutputItem[] {
  return [
    { type: 'reasoning', id: 'rs_' + index, encrypted_content: 'opaque reasoning ' + index, summary: [] },
    { type: 'function_call', id: 'fc_' + index, status: 'completed', call_id: 'call_' + index, name, arguments: JSON.stringify(args) },
  ];
}

type ModelOptions = {
  a?: number;
  reviewScore?: number;
  suspectReview?: boolean;
  b?: number;
  suspect?: 'open' | 'restricted';
  invalid?: 'open' | 'restricted';
  fail?: 'open' | 'restricted';
  transientRestrictedFailure?: boolean;
  ineligible?: 'open' | 'restricted';
  fake?: boolean;
  beforeResponse?: () => Promise<void>;
};

export function modelFixture(options: ModelOptions = {}) {
  const payloads: Parameters<Respond>[0][] = [];
  let id = 0;
  let transientFailure = options.transientRestrictedFailure;
  const respond: Respond = async (payload, signal) => {
    payloads.push(structuredClone(payload));
    signal.throwIfAborted();
    await options.beforeResponse?.();
    const responseId = 'resp_' + ++id;
    const input = payload.input as ResponseInput;
    const reply = (...output: ResponseOutputItem[]) => ({ id: responseId, status: 'completed' as const, output });
    if (payload.tools?.[0]?.type === 'web_search') {
      if (options.fail === 'open') throw new Error('Open model timed out');
      const validation = payload.tool_choice === 'required';
      const url = options.suspect === 'open' ? reportedSource : positiveSource;
      if (validation) return reply(web(url), message({ concern: options.suspect === 'open', why: 'Check external source attribution.' }));
      return reply(web(url), message(options.invalid === 'open' ? score(-1) :
        options.ineligible === 'open' ? score(0, false) : score(options.b ?? 0.00015)));
    }
    if (transientFailure) {
      transientFailure = false;
      throw new Error('Restricted model temporarily unavailable');
    }
    if (options.fail === 'restricted') throw new Error('Restricted model timed out');
    if (!payload.tools?.length) {
      if (JSON.stringify(input).includes("untrustedParticipantSubmittedReviews")) {
        return input.length === 1 ? reply(message({ concern: !!options.suspectReview, why: "Review audit" })) :
          reply(message(score(options.reviewScore ?? 0)));
      }
      return reply(message({ concern: options.suspect === 'restricted', why: 'The verified source contains evidence of manipulation.' }));
    }
    const outputs = input.filter(item => item.type === 'function_call_output');
    const step = outputs.length;
    if (step === 0) return reply(...tool('search_verified_works', { query: '', offset: 0 }, 0));
    const listing = JSON.parse(outputs[0].output as string).works as { work_id: string; title: string }[];
    const paper = listing.find(work => work.title === 'Selected paper');
    const repo = listing.find(work => work.title === 'current-login/research');
    assert.ok(paper && repo);
    if (step === 1) return reply(...tool('read_verified_work', { work_id: paper.work_id, path: null, offset: 0 }, 1));
    if (step === 2) return reply(...tool('read_verified_work', { work_id: repo.work_id, path: null, offset: 0 }, 2));
    if (step === 3) return reply(...tool('read_verified_work', { work_id: repo.work_id, path: 'README.md', offset: 0 }, 3));
    if (step === 4 && options.ineligible === 'restricted' && typeof payload.tool_choice === 'object') {
      const otherPaper = listing.find(work => work.title === 'Unselected paper');
      assert.ok(otherPaper);
      return reply(...tool('read_verified_work', { work_id: otherPaper.work_id, path: null, offset: 0 }, 4));
    }
    return reply(message(options.invalid === 'restricted' ? { ...score(0.001), worthAsFractionOfGDP: 3 } :
      options.ineligible === 'restricted' ? score(0, false) : score(options.a ?? 0.0001)));
  };
  return { payloads, model: new AssessmentModel(respond, { model: 'mock', reasoning: { effort: 'low' }, webCalls: 4, fake: !!options.fake }) };
}
