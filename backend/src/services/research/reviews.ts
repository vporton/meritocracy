import { Parser } from 'htmlparser2';
import { evidenceUrl, getPublicEvidence, type EvidenceHttp } from './publicEvidenceHttp.js';
import { plainText } from './verifiedWorks.js';

export function parseReviewUrls(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('Invalid review list');
  return [...new Set(value.map(raw => {
    if (typeof raw !== 'string' || /[\x00-\x1f\x7f]/.test(raw)) throw new Error('Invalid URL');
    const url = evidenceUrl(raw.trim()).href;
    return evidenceUrl(url).href;
  }))];
}

export type Review = { url: string; text: string; linkedFrom?: string };

function directLinks(body: string, base: string, html: boolean, seen: Set<string>) {
  const links: string[] = [];
  function add(raw: string) {
    if (links.length >= 2 || !raw || raw.startsWith('#') || raw.length > 2048) return;
    try {
      const target = new URL(raw, base);
      target.hash = '';
      const url = evidenceUrl(target.href).href;
      if (!seen.has(url)) {
        seen.add(url);
        links.push(url);
      }
    } catch {
      // Ignore unsupported destinations without dropping the review.
    }
  }
  if (html) {
    new Parser({
      onopentag(name, attributes) {
        if (name === 'a' && attributes.href) add(attributes.href);
      },
    }).end(body);
  } else {
    for (const match of body.matchAll(/https:\/\/[^\s<>"']+/g)) {
      add(match[0].replace(/[.,;)]+$/, ''));
      if (links.length === 2) break;
    }
  }
  return links;
}

export async function readReviews(urls: string[], http: EvidenceHttp = getPublicEvidence): Promise<Review[]> {
  const roots = parseReviewUrls(urls);
  const seen = new Set(roots);
  const signal = AbortSignal.timeout(8000);
  async function read(url: string, linkedFrom?: string): Promise<Review[]> {
    try {
      const page = await http(url, { accept: 'text/html, text/plain', maxBytes: 512000, signal });
      if (page.status !== 200 || !['text/html', 'text/plain'].includes(page.type)) return [];
      const html = page.type === 'text/html';
      const text = (html ? plainText(page.text) : page.text.trim()).slice(0, linkedFrom ? 1500 : 4000);
      if (linkedFrom) return text ? [{ url, text, linkedFrom }] : [];
      const links = directLinks(page.text, url, html, seen);
      const children = await Promise.all(links.map(link => read(link, url)));
      return [...(text ? [{ url, text }] : []), ...children.flat()];
    } catch {
      return [];
    }
  }
  // Bound concurrent downloads independently of the number of submitted URLs.
  const results: Review[][] = [];
  let next = 0;
  async function worker() {
    while (next < roots.length && !signal.aborted) {
      const index = next++;
      results[index] = await read(roots[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, roots.length) }, worker));
  return results.flat();
}
