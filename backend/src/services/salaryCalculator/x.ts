import { createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { calculatorPath, consentText, formatAnnualSalary, frontendOrigin, registrationUrl } from './input.js';

const xOrigin = 'https://api.x.com';
const postsEndpoint = xOrigin + '/2/tweets';
const optInPost = z.object({
  id: z.string().regex(/^\d{1,20}$/),
  text: z.string(),
  author_id: z.string(),
  created_at: z.string(),
});
const includedUsers = z.object({ users: z.array(z.object({ id: z.string(), username: z.string() })) });
const postLookup = z.object({ data: optInPost, includes: includedUsers });
const recentSearch = z.object({ data: z.array(optInPost).optional(), includes: includedUsers.optional() });
const optInFields = { expansions: 'author_id', 'tweet.fields': 'author_id,created_at', 'user.fields': 'username' };

function matchesOptIn(
  post: z.infer<typeof optInPost>, users: z.infer<typeof includedUsers>['users'], handle: string,
): boolean {
  const age = Date.now() - Date.parse(post.created_at);
  return age >= 0 && age < 7 * 24 * 60 * 60_000 && post.text.trim() === consentText &&
    users.some(user => user.id === post.author_id && user.username.toLowerCase() === handle);
}

async function readX(path: string, query: URLSearchParams) {
  const bearer = process.env.X_BEARER_TOKEN || process.env.X_OAUTH2_USER_ACCESS_TOKEN;
  if (!bearer) {
    console.warn('X opt-in check unavailable: configure X_BEARER_TOKEN or X_OAUTH2_USER_ACCESS_TOKEN');
    throw new Error('X read credential unavailable');
  }
  return fetch(postsEndpoint + path + '?' + query, {
    headers: { Authorization: 'Bearer ' + bearer },
    signal: AbortSignal.timeout(8_000),
    redirect: 'error',
  });
}

export async function findXOptIn(handle: string): Promise<string | undefined> {
  const query = new URLSearchParams({
    ...optInFields, max_results: '10', query: `from:${handle} "I opt in to a public SciWard salary estimate" -is:retweet`,
  });
  const response = await readX('/search/recent', query);
  if (!response.ok) {
    console.warn('X opt-in search returned HTTP', response.status);
    throw new Error('X search failed');
  }
  const { data, includes } = recentSearch.parse(await response.json());
  return data?.find(post => matchesOptIn(post, includes?.users ?? [], handle))?.id;
}

export async function hasXOptIn(handle: string, postId: string): Promise<boolean> {
  const response = await readX('/' + postId, new URLSearchParams(optInFields));
  if (response.status === 404 || response.status === 403) return false;
  if (!response.ok) throw new Error('X lookup failed with HTTP ' + response.status);
  const post = postLookup.safeParse(await response.json());
  return post.success && post.data.data.id === postId &&
    matchesOptIn(post.data.data, post.data.includes.users, handle);
}

const rfc3986 = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g,
  char => '%' + char.charCodeAt(0).toString(16).toUpperCase());

export class SalaryPostError extends Error {
  constructor(readonly code: 'notConfigured' | 'rejected', readonly httpStatus?: number) {
    super(code === 'notConfigured' ? 'X account write credentials unavailable' : 'X post rejected');
  }
}

function xWriteAuthorization(): string {
  const userBearer = process.env.X_OAUTH2_USER_ACCESS_TOKEN;
  if (userBearer) return 'Bearer ' + userBearer;
  const { X_CONSUMER_KEY, X_CONSUMER_KEY_SECRET, X_ACCESS_TOKEN, X_ACCESS_TOKEN_SECRET } = process.env;
  if (!X_CONSUMER_KEY || !X_CONSUMER_KEY_SECRET || !X_ACCESS_TOKEN || !X_ACCESS_TOKEN_SECRET) {
    throw new SalaryPostError('notConfigured');
  }
  const oauth = {
    oauth_consumer_key: X_CONSUMER_KEY,
    oauth_nonce: randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: X_ACCESS_TOKEN,
    oauth_version: '1.0',
  };
  const parameters = Object.entries(oauth).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const normalized = parameters.map(([key, value]) => key + '=' + rfc3986(value)).join('&');
  const base = ['POST', postsEndpoint, normalized].map(rfc3986).join('&');
  const key = [X_CONSUMER_KEY_SECRET, X_ACCESS_TOKEN_SECRET].map(rfc3986).join('&');
  const signature = createHmac('sha1', key).update(base).digest('base64');
  return 'OAuth ' + [...parameters, ['oauth_signature', signature]]
    .map(([name, value]) => name + '="' + rfc3986(value) + '"').join(', ');
}

type PublicIdentifiers = { githubHandle: string | null; orcidId: string | null; xHandle: string | null };

export function salaryPostText(identifiers: PublicIdentifiers, annualUsd: bigint): string {
  const identities = [
    identifiers.xHandle && '@' + identifiers.xHandle,
    identifiers.githubHandle && 'GitHub: https://github.com/' + identifiers.githubHandle,
    identifiers.orcidId && 'ORCID: https://orcid.org/' + identifiers.orcidId,
  ].filter(Boolean);
  return [
    'SciWard recommended annual salary: ' + formatAnnualSalary(annualUsd) + ' USD.',
    ...identities,
    'Salary calculator: ' + frontendOrigin() + calculatorPath,
    'Registration is free: ' + registrationUrl(),
  ].join('\n');
}

export async function publishSalaryPost(
  request: PublicIdentifiers & { xConsentPostId: string | null }, annualUsd: bigint,
): Promise<string> {
  const authorization = xWriteAuthorization();
  const canMention = request.xHandle && request.xConsentPostId &&
    await hasXOptIn(request.xHandle, request.xConsentPostId);
  const response = await fetch(postsEndpoint, {
    method: 'POST',
    headers: { Authorization: authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: salaryPostText({ ...request, xHandle: canMention ? request.xHandle : null }, annualUsd) }),
    signal: AbortSignal.timeout(12_000),
    redirect: 'error',
  });
  if (!response.ok) throw new SalaryPostError('rejected', response.status);
  const reply = z.object({ data: z.object({ id: z.string().regex(/^\d{1,20}$/) }) }).parse(await response.json());
  return reply.data.id;
}
