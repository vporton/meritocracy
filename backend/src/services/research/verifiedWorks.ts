import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { EvidenceError, getPublicEvidence, readDoiText, type EvidenceHttp } from './publicEvidenceHttp.js';

export type ResearchAccount = { orcidId: string | null; githubHandle: string | null; githubAccountId: string | null };
export type EvidenceConfig = { orcidSandbox: boolean; orcidToken?: string; githubToken?: string };
type Work = {
  title: string;
  description: string;
  provenance: string;
} & (
  | { provider: 'orcid'; code: number; orcid: string; doi?: string; linkedUrl?: string }
  | { provider: 'github'; owner: string; ownerId: string; repo: string; repoId: number; license: string }
);

const githubApi = 'https://api.github.com';
const repoName = /^[A-Za-z0-9_.-]{1,100}$/;
const username = /^[A-Za-z0-9-]{1,39}$/;
const gitHash = /^[0-9a-f]{40}$/;
const orcidId = /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/;
const doiPattern = /^10\.\d{4,9}\/[a-z0-9._;()/:-]{1,170}$/i;
const pageSize = 12;
const excerptSize = 4_000;
const maxFileSize = 256_000;
const maxWorksPerProvider = 300;

function field(value: unknown, limit = 500): string {
  return typeof value === 'string' ? value.slice(0, limit) : '';
}

export function validRepositoryPath(path: string): boolean {
  return path.length <= 240 && path.split('/').every(part =>
    /^[\w.@+-][\w .@+-]*$/.test(part) && part !== '.' && part !== '..'
  );
}

const textFile = /(?:^|\/)(?:readme|license|copying|makefile)(?:\.[\w-]+)?$|\.(?:md|rst|txt|adoc|js|jsx|ts|tsx|py|rs|go|java|kt|c|cpp|h|hpp|cs|rb|sh|sol|mo|r|jl|scala|ml|hs|swift|tex|toml)$/i;
const excludedFiles = /(?:^|\/)(?:\.git|\.github|\.env|node_modules|vendor|dist|build)(?:[./]|$)|(?:^|\/)(?:credentials|secrets?|id_rsa)(?:[./]|$)/i;

function isPublicOrcidWork(visibility: unknown): boolean {
  return visibility === 'public' || visibility === 'PUBLIC';
}

function doiFrom(record: any): string | undefined {
  const ids = record?.['external-ids']?.['external-id'];
  if (!Array.isArray(ids)) return undefined;
  const values = ids
    .filter(id => id?.['external-id-type'] === 'doi' && id?.['external-id-relationship'] === 'self')
    .map(id => field(id['external-id-value']).trim().replace(/^https:\/\/doi\.org\//i, '').toLowerCase())
    .filter(value => doiPattern.test(value) && !value.split('/').some(part => part === '.' || part === '..' || !part));
  const unique = [...new Set(values)];
  return unique.length === 1 ? unique[0] : undefined;
}

function doiPath(doi: string): string {
  return doi.split('/').map(encodeURIComponent).join('/');
}

export function plainText(value: string): string {
  const pieces: string[] = [];
  let hidden: string | undefined;
  let start = 0;
  for (const tag of value.matchAll(/<!--|-->|<\/?([a-z][\w:-]*)\b[^<>]{0,4096}>/gi)) {
    if (!hidden) pieces.push(value.slice(start, tag.index));
    const name = tag[1]?.toLowerCase();
    if (hidden) {
      if (hidden === tag[0] || (hidden === name && tag[0].startsWith('</'))) hidden = undefined;
    } else if (tag[0] === '<!--') {
      hidden = '-->';
    } else if (name && ['script', 'style', 'nav', 'footer', 'head'].includes(name) && !tag[0].startsWith('</')) {
      hidden = name;
    }
    start = tag.index! + tag[0].length;
  }
  if (!hidden) pieces.push(value.slice(start));
  return pieces.join(' ').replace(/\s+/g, ' ').trim();
}

const searchArgs = z.strictObject({ query: z.string().max(250), offset: z.int().min(0).max(600) });
const readArgs = z.strictObject({
  work_id: z.uuid(),
  path: z.string().max(240).nullable(),
  offset: z.int().min(0).max(1_500_000),
});

type FileEntry = { path: string; sha: string; size: number };
type RepoTree = { base: string; commit: string; files: FileEntry[] };
type Document = { text: string; provenance: string; hasFullText: boolean; authors?: string[]; linkedAuthor?: boolean };

export class VerifiedWorks {
  constructor(private readonly config: EvidenceConfig, private readonly http = getPublicEvidence) {}

  private get orcidApi(): string {
    return this.config.orcidSandbox ? 'https://pub.sandbox.orcid.org/v3.0' : 'https://pub.orcid.org/v3.0';
  }

  private async json(url: string, signal: AbortSignal, service?: 'orcid' | 'github', missing = false): Promise<any> {
    const token = service === 'orcid' ? this.config.orcidToken :
      service === 'github' ? this.config.githubToken : undefined;
    const reply = await this.http(url, {
      accept: service === 'orcid' ? 'application/vnd.orcid+json' : 'application/json',
      maxBytes: 4_000_000,
      signal: AbortSignal.any([signal, AbortSignal.timeout(7_000)]),
      token,
    });
    if (reply.status === 404 && missing) return undefined;
    if (reply.status !== 200 || !/^application\/(?:vnd\.[\w.+-]+\+)?json$/.test(reply.type)) {
      throw new EvidenceError('INVALID_PROVIDER_RESPONSE');
    }
    return JSON.parse(reply.text);
  }

  async snapshot(account: ResearchAccount, signal: AbortSignal): Promise<Work[]> {
    const [orcid, github] = await Promise.all([
      this.orcidWorks(account.orcidId, signal),
      this.githubWorks(account.githubHandle, account.githubAccountId, signal),
    ]);
    // Give both providers space on the first results page without changing their order within each provider.
    const works: Work[] = [];
    for (let i = 0; i < Math.max(orcid.length, github.length); i++) {
      if (i < orcid.length) works.push(orcid[i]);
      if (i < github.length) works.push(github[i]);
    }
    return works;
  }

  private async orcidWorks(orcid: string | null, signal: AbortSignal): Promise<Work[]> {
    if (!orcid || !orcidId.test(orcid)) return [];
    const result = await this.json(this.orcidApi + '/' + orcid + '/works', signal, 'orcid');
    if (!Array.isArray(result?.group)) throw new EvidenceError('INVALID_PROVIDER_RESPONSE');
    const works: Work[] = [];
    for (const group of result.group) {
      const summaries = group?.['work-summary'];
      if (!Array.isArray(summaries)) continue;
      const entry = summaries.find((work: any) =>
        isPublicOrcidWork(work?.visibility) && Number.isSafeInteger(work?.['put-code']) && work['put-code'] > 0
      );
      const title = field(entry?.title?.title?.value);
      if (!title) continue;
      const code = entry['put-code'];
      const doi = doiFrom(entry);
      const year = field(entry['publication-date']?.year?.value, 4);
      works.push({
        provider: 'orcid', code, orcid, doi, title, linkedUrl: field(entry.url?.value, 2048),
        description: [field(entry.type, 100), field(entry['journal-title']?.value, 200), year].filter(Boolean).join(' · '),
        provenance: this.orcidApi + '/' + orcid + '/work/' + code,
      });
      if (works.length === maxWorksPerProvider) break;
    }
    return works;
  }

  private async githubWorks(handle: string | null, id: string | null, signal: AbortSignal): Promise<Work[]> {
    if (!handle || !username.test(handle) || !id || !/^[1-9]\d{0,19}$/.test(id)) return [];
    // Resolve the current login by immutable OAuth account ID; handles can change or be reused.
    const profile = await this.json(githubApi + '/user/' + id, signal, 'github', true);
    if (!profile) return [];
    if (String(profile.id) !== id || typeof profile.login !== 'string' || !username.test(profile.login)) throw new EvidenceError('INVALID_PROVIDER_RESPONSE');
    const owner = profile.login;
    const works: Work[] = [];
    for (let page = 1; page <= maxWorksPerProvider / 100; page++) {
      const repos = await this.json(githubApi + '/users/' + owner + '/repos?type=owner&per_page=100&sort=pushed&page=' + page, signal, 'github');
      if (!Array.isArray(repos) || repos.length > 100) throw new EvidenceError('INVALID_PROVIDER_RESPONSE');
      for (const repo of repos) {
        const license = field(repo?.license?.spdx_id, 100);
        if (String(repo?.owner?.id) !== id || repo.private !== false || repo.fork !== false ||
            repo.visibility !== 'public' || !Number.isSafeInteger(repo.id) || typeof repo.name !== 'string' || !repoName.test(repo.name) ||
            !validRepositoryPath(repo.name) || !license || license === 'NOASSERTION') continue;
        works.push({
          provider: 'github', owner, ownerId: id, repo: repo.name, repoId: repo.id, license,
          title: owner + '/' + repo.name,
          description: [field(repo.description), field(repo.language, 50), license].filter(Boolean).join(' · '),
          provenance: 'https://github.com/' + owner + '/' + repo.name,
        });
      }
      if (repos.length < 100) break;
    }
    return works;
  }

  private async crossrefRecord(doi: string, signal: AbortSignal) {
    const response = await this.json('https://api.crossref.org/works/' + doiPath(doi), signal, undefined, true);
    if (response && field(response.message?.DOI).toLowerCase() !== doi) {
      throw new EvidenceError('INVALID_PROVIDER_RESPONSE');
    }
    return response?.message;
  }

  private async readPublication(
    work: Extract<Work, { provider: 'orcid' }>,
    signal: AbortSignal,
    getCrossrefRecord: (doi: string) => Promise<any>,
  ): Promise<Document> {
    const record = await this.json(this.orcidApi + '/' + work.orcid + '/work/' + work.code, signal, 'orcid');
    if (!isPublicOrcidWork(record?.visibility) || record?.['put-code'] !== work.code || doiFrom(record) !== work.doi) {
      throw new EvidenceError('INVALID_PROVIDER_RESPONSE');
    }
    const description = plainText(field(record['short-description'], 10_000));
    if (!work.doi) {
      // Recognize only exact IDs in supported repository links on this work.
      // The model cannot choose a URL, and equivalent stable endpoints are generated here.
      const linked = work.linkedUrl && work.linkedUrl === field(record.url?.value, 2048) ? work.linkedUrl : '';
      const arxivId = /^https:\/\/arxiv\.org\/(?:abs|html)\/(\d{4}\.\d{4,5}(?:v\d+)?)\/?$/.exec(linked)?.[1];
      const pmcId = /^https:\/\/pmc\.ncbi\.nlm\.nih\.gov\/articles\/(PMC\d+)\/?$/.exec(linked)?.[1];
      const exactUrl = arxivId ? 'https://arxiv.org/html/' + arxivId : pmcId ? this.pmcTextUrl(pmcId) : undefined;
      const fullText = exactUrl ? await this.readExactPublication(exactUrl, signal) : undefined;
      return { text: plainText(fullText ?? '') || description, provenance: fullText ? linked : work.provenance, hasFullText: !!fullText };
    }

    const canonical = 'https://doi.org/' + doiPath(work.doi);
    const message = await getCrossrefRecord(work.doi);
    const abstract = plainText(field(message?.abstract, 15_000));
    const primary = field(message?.resource?.primary?.URL, 2048);
    const registered = Array.isArray(message?.link) ? message.link.slice(0, 20)
      .filter(link => /^(?:text\/(?:html|plain|xml)|application\/(?:xhtml\+xml|xml))$/.test(link?.['content-type']))
      .map(link => field(link.URL, 2048)) : [];
    if (primary) registered.push(primary);

    // Europe PMC binds an exact DOI to a public full-text XML resource.
    const query = new URLSearchParams({ query: 'DOI:"' + work.doi + '"', format: 'json', pageSize: '5' });
    const pmc = await this.json('https://www.ebi.ac.uk/europepmc/webservices/rest/search?' + query, signal)
      .catch(() => {
        // The DOI and ORCID evidence remain usable when this extra index is unavailable.
        signal.throwIfAborted();
        return { resultList: { result: [] } };
      });
    const results = pmc?.resultList?.result;
    if (!Array.isArray(results)) throw new EvidenceError('INVALID_PROVIDER_RESPONSE');
    const ids = [...new Set<string>(results
      .filter(entry => field(entry?.doi).toLowerCase() === work.doi && /^PMC\d+$/.test(entry?.pmcid))
      .map(entry => entry.pmcid))];
    const arxiv = /^10\.48550\/arxiv\.(\d{4}\.\d{4,5}(?:v\d+)?)$/.exec(work.doi);
    const exactUrl = arxiv ? 'https://arxiv.org/html/' + arxiv[1] : ids.length === 1 ? this.pmcTextUrl(ids[0]) : undefined;
    let fullText: string | undefined;
    try {
      fullText = exactUrl ? await this.readExactPublication(exactUrl, signal) : undefined;
      if (!fullText && registered.length) {
        fullText = await readDoiText(this.http, canonical, registered, AbortSignal.any([signal, AbortSignal.timeout(12_000)]));
      }
    } catch (error) {
      // A publisher failure cannot erase the exact record's available abstract.
      signal.throwIfAborted();
      if (!abstract && !description &&
          (!(error instanceof EvidenceError) || error.code !== 'UNSAFE_DESTINATION')) throw error;
    }
    const authors = Array.isArray(message?.author) ? message.author : [];
    const linkedAuthor = authors.some(author => typeof author?.ORCID === 'string' &&
      author.ORCID.replace(/^https?:\/\/orcid\.org\//i, '').toUpperCase() === work.orcid);
    return {
      text: plainText(fullText ?? '') || abstract || description, provenance: canonical, hasFullText: !!fullText,
      authors: authors.slice(0, 30).map(author => [field(author?.given, 100), field(author?.family, 100)].filter(Boolean).join(' ')),
      linkedAuthor,
    };
  }

  private pmcTextUrl(id: string): string {
    return 'https://www.ebi.ac.uk/europepmc/webservices/rest/' + id + '/fullTextXML';
  }

  private async readExactPublication(url: string, signal: AbortSignal): Promise<string | undefined> {
    const reply = await this.http(url, {
      accept: 'text/html, application/xml', maxBytes: 1_500_000,
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    });
    if (reply.status === 404 || reply.status === 403) return undefined;
    if (reply.status === 200 && /^(?:text\/(?:html|plain|xml)|application\/(?:xhtml\+xml|xml))$/.test(reply.type)) return reply.text;
    throw new EvidenceError('INVALID_PROVIDER_RESPONSE');
  }

  private async repoTree(work: Extract<Work, { provider: 'github' }>, signal: AbortSignal): Promise<RepoTree> {
    const base = githubApi + '/repos/' + work.owner + '/' + work.repo;
    const repo = await this.json(base, signal);
    if (repo?.id !== work.repoId || String(repo?.owner?.id) !== work.ownerId || repo?.private !== false ||
        repo?.fork !== false || repo.visibility !== 'public' || repo.license?.spdx_id !== work.license) {
      throw new EvidenceError('INVALID_PROVIDER_RESPONSE');
    }
    if (repo.size === 0) return { base, commit: '', files: [] };
    // The Git tree and blobs are addressed by object hashes at the selected commit.
    const commits = await this.json(base + '/commits?per_page=1', signal);
    const commit = commits?.[0]?.sha;
    const sha = commits?.[0]?.commit?.tree?.sha;
    if (typeof commit !== 'string' || !gitHash.test(commit) || typeof sha !== 'string' || !gitHash.test(sha)) throw new EvidenceError('INVALID_PROVIDER_RESPONSE');
    const tree = await this.json(base + '/git/trees/' + sha + '?recursive=1', signal);
    if (tree?.sha !== sha || !Array.isArray(tree.tree)) throw new EvidenceError('INVALID_PROVIDER_RESPONSE');
    const files = tree.tree.filter((entry: any) =>
      entry.type === 'blob' && ['100644', '100755'].includes(entry.mode) &&
      typeof entry.path === 'string' && validRepositoryPath(entry.path) &&
      textFile.test(entry.path) && !excludedFiles.test(entry.path) &&
      gitHash.test(entry.sha) && Number.isSafeInteger(entry.size) && entry.size <= maxFileSize
    ).map(({ path, sha, size }: FileEntry) => ({ path, sha, size }));
    return { base, commit, files };
  }

  private async readBlob(base: string, file: FileEntry, signal: AbortSignal): Promise<string> {
    const blob = await this.json(base + '/git/blobs/' + file.sha, signal);
    if (blob?.sha !== file.sha || blob?.size !== file.size || blob?.encoding !== 'base64' ||
        typeof blob.content !== 'string' || blob.content.length > maxFileSize * 1.5) {
      throw new EvidenceError('INVALID_PROVIDER_RESPONSE');
    }
    const buffer = Buffer.from(blob.content, 'base64');
    if (buffer.length !== file.size || buffer.includes(0)) throw new EvidenceError('INVALID_PROVIDER_RESPONSE');
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  }

  /** New IDs and caches for each restricted run. No model-controlled provider parameters. */
  scope(works: readonly Work[], signal: AbortSignal) {
    const manifest = new Map<string, Work>(works.map(work => [randomUUID(), work]));
    const documents = new Map<string, Document>();
    const trees = new Map<string, RepoTree>();
    const triedDocuments = new Set<string>();
    const unavailableWorks = new Set<string>();
    const crossrefRecords = new Map<string, unknown>();
    const sources = new Set<string>();
    const providersRead = new Set<Work['provider']>();
    const excerpts: string[] = [];
    let providerFailure = false;

    function describeWork(work_id: string, work: Work) {
      return {
        work_id, title: work.title, description: work.description, provider: work.provider,
        ...(work.provider === 'orcid' && work.doi ? { doi: work.doi } : {}),
      };
    }

    function unreadWorks() {
      return [...manifest].filter(([id, work]) => {
        if (unavailableWorks.has(id)) return false;
        if (work.provider === 'orcid') return !triedDocuments.has(id + ':');
        const tree = trees.get(id);
        return !tree || tree.files.some(file => !triedDocuments.has(id + ':' + file.path));
      });
    }

    const getCrossrefRecord = async (doi: string, requestSignal = signal) => {
      if (crossrefRecords.has(doi)) return crossrefRecords.get(doi);
      const record = await this.crossrefRecord(doi, requestSignal);
      crossrefRecords.set(doi, record);
      return record;
    };

    return {
      get hasUnreadWorks() { return unreadWorks().length > 0; },
      suggestWorkReads: async () => {
        const candidates = unreadWorks().slice(0, pageSize);
        // Look up only a few exact DOI records, and only when the model needs
        // another candidate. It still selects which work and files to read.
        const lookup = AbortSignal.any([signal, AbortSignal.timeout(2_500)]);
        await Promise.all(candidates.filter(([, work]) => work.provider === 'orcid' && work.doi)
          .slice(0, 4).map(async ([, work]) => {
            if (work.provider === 'orcid' && work.doi) await getCrossrefRecord(work.doi, lookup).catch(() => undefined);
          }));
        return candidates.map(([id, work]) => {
          const hint = work.provider === 'orcid' && work.doi
            ? crossrefRecords.get(work.doi) as { abstract?: unknown; resource?: { primary?: { URL?: unknown } } } | undefined
            : undefined;
          const paths = trees.get(id)?.files
            .filter(file => !triedDocuments.has(id + ':' + file.path)).slice(0, 4).map(file => file.path);
          return {
            ...describeWork(id, work),
            ...(field(hint?.abstract).trim() ? { abstract_available: true } : {}),
            ...(hint?.resource?.primary?.URL ? { registered_publisher: true } : {}),
            ...(paths?.length ? { suggested_paths: paths } : {}),
          };
        }).sort((a, b) =>
          Number(providersRead.has(a.provider)) - Number(providersRead.has(b.provider)) ||
          Number(Boolean(b.abstract_available)) - Number(Boolean(a.abstract_available)) ||
          Number(Boolean(b.registered_publisher || b.suggested_paths)) -
          Number(Boolean(a.registered_publisher || a.suggested_paths)));
      },
      sources,
      excerpts,
      get providerFailure() { return providerFailure; },
      dispatch: async (name: string, raw: string): Promise<object> => {
        let input: unknown;
        try {
          if (raw.length > 1_000) return { error: 'INVALID_ARGUMENTS' };
          input = JSON.parse(raw);
        } catch {
          return { error: 'INVALID_ARGUMENTS' };
        }
        if (name === 'search_verified_works') {
          const args = searchArgs.safeParse(input);
          if (!args.success) return { error: 'INVALID_ARGUMENTS' };
          const { query, offset } = args.data;
          const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
          const matches = [...manifest].filter(([, work]) => terms.every(term =>
            (work.title + ' ' + work.description + ' ' + work.provider + ' ' +
              (work.provider === 'orcid' ? work.doi ?? '' : '')).toLowerCase().includes(term)));
          return {
            works: matches.slice(offset, offset + pageSize).map(([id, work]) => describeWork(id, work)),
            next_offset: offset + pageSize < matches.length ? offset + pageSize : null,
          };
        }
        if (name !== 'read_verified_work') return { error: 'UNKNOWN_TOOL' };
        const args = readArgs.safeParse(input);
        if (!args.success) return { error: 'INVALID_ARGUMENTS' };
        const { work_id, path, offset } = args.data;
        const work = manifest.get(work_id);
        if (!work || (path !== null && (work.provider !== 'github' || !validRepositoryPath(path)))) {
          return { error: 'OUTSIDE_MANIFEST' };
        }

        const cacheKey = work_id + ':' + (path ?? '');
        try {
          let document = documents.get(cacheKey);
          if (!document && work.provider === 'github') {
            let tree = trees.get(work_id);
            if (!tree) {
              tree = await this.repoTree(work, signal);
              trees.set(work_id, tree);
            }
            if (path === null) {
              return {
                paths: tree.files.slice(offset, offset + pageSize).map(file => file.path),
                next_offset: offset + pageSize < tree.files.length ? offset + pageSize : null,
              };
            }
            const file = tree.files.find(entry => entry.path === path);
            if (!file) return { error: 'OUTSIDE_MANIFEST' };
            document = {
              text: await this.readBlob(tree.base, file, signal),
              provenance: work.provenance + '/blob/' + tree.commit + '/' + file.path.split('/').map(encodeURIComponent).join('/'),
              hasFullText: true,
            };
          }
          if (!document && work.provider === 'orcid') {
            document = await this.readPublication(work, signal, getCrossrefRecord);
          }
          if (!document) return { error: 'UNAVAILABLE' };
          documents.set(cacheKey, document);
          if (offset === 0 || !document.text.trim()) triedDocuments.add(cacheKey);
          const text = document.text.slice(offset, offset + excerptSize);
          if (text.trim()) {
            sources.add(document.provenance);
            providersRead.add(work.provider);
            excerpts.push(JSON.stringify({ title: work.title, path, offset, text }));
          }
          return {
            title: work.title, association: work.provider === 'orcid' ? 'ORCID record assertion' : 'Owned public repository',
            full_text_available: document.hasFullText,
            ...(document.authors ? { registry_authors: document.authors, registry_links_orcid: document.linkedAuthor } : {}),
            text,
            next_offset: offset + excerptSize < document.text.length ? offset + excerptSize : null,
          };
        } catch {
          providerFailure = true;
          triedDocuments.add(cacheKey);
          if (work.provider === 'github' && !trees.has(work_id)) unavailableWorks.add(work_id);
          return { error: 'PROVIDER_UNAVAILABLE' };
        }
      },
    };
  }
}
