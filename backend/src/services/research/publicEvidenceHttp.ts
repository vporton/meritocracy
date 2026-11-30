import { Resolver } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(network, prefix);

export function publicAddress(addresses: string[]): string {
  if (!addresses.length || addresses.some(ip => isIP(ip) !== 4 || blocked.check(ip))) {
    throw new EvidenceError('UNSAFE_DESTINATION');
  }
  return addresses[0];
}

export class EvidenceError extends Error {
  constructor(readonly code: 'UNSAFE_DESTINATION' | 'UNAVAILABLE' | 'LIMIT' | 'INVALID_PROVIDER_RESPONSE') {
    super(code);
  }
}

export function evidenceUrl(raw: string): URL {
  // Check before WHATWG URL normalization removes dot segments and backslashes.
  if (raw.length > 2048 || !raw.startsWith('https://') || /[\s\\#]/.test(raw)) {
    throw new EvidenceError('UNSAFE_DESTINATION');
  }
  const path = raw.slice(8).split('?')[0];
  if (/(?:^|\/)\.{1,2}(?:\/|$)|%(?:00|25|2e|2f|5c)/i.test(path)) {
    throw new EvidenceError('UNSAFE_DESTINATION');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new EvidenceError('UNSAFE_DESTINATION');
  }
  if (url.username || url.password || url.port || url.hostname.endsWith('.') || isIP(url.hostname) ||
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname) ||
      /\.(?:local|internal|localhost|home|arpa|onion|test|invalid)$/.test(url.hostname)) {
    throw new EvidenceError('UNSAFE_DESTINATION');
  }
  return url;
}

type EvidenceResponse = { status: number; type: string; location?: string; text: string };
export type EvidenceHttp = (
  url: string, options: { accept: string; maxBytes: number; signal: AbortSignal; token?: string }
) => Promise<EvidenceResponse>;

export const getPublicEvidence: EvidenceHttp = async (raw, { accept, maxBytes, signal, token }) => {
  const url = evidenceUrl(raw);
  // Use the resolved IP for the connection and the original DNS name for TLS
  // verification. Neither the HTTP client nor a redirect can resolve it again.
  const resolver = new Resolver({ timeout: 2_000, tries: 1 });
  signal.throwIfAborted();
  const stop = () => resolver.cancel();
  signal.addEventListener('abort', stop, { once: true });
  let address: string;
  try {
    address = publicAddress(await resolver.resolve4(url.hostname));
  } finally {
    signal.removeEventListener('abort', stop);
  }

  return new Promise<EvidenceResponse>((resolve, reject) => {
    const req = request({
      hostname: address,
      servername: url.hostname,
      port: 443,
      method: 'GET',
      path: url.pathname + url.search,
      agent: false,
      signal,
      headers: {
        Host: url.hostname,
        Accept: accept,
        'Accept-Encoding': 'identity',
        'User-Agent': 'SciWard-Research',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    }, res => {
      const status = res.statusCode ?? 0;
      const type = (res.headers['content-type'] ?? '').split(';')[0].toLowerCase();
      res.on('error', reject);
      if (status !== 200) {
        resolve({ status, type, location: res.headers.location, text: '' });
        res.destroy();
        return;
      }
      if ((res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') ||
          Number(res.headers['content-length']) > maxBytes) {
        res.destroy(new EvidenceError('LIMIT'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) res.destroy(new EvidenceError('LIMIT'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          resolve({ status, type, text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
};

/** A publisher redirect is authorized only when its exact target belongs to this DOI. */
export async function readDoiText(
  http: EvidenceHttp, doiUrl: string, registered: string[], signal: AbortSignal,
): Promise<string | undefined> {
  const allowed = new Set<string>();
  for (const candidate of registered) {
    try {
      const url = evidenceUrl(candidate);
      if (url.hostname !== 'doi.org') allowed.add(url.href);
    } catch {
      // A registration record can contain ambiguous or unsupported URLs.
    }
  }
  const options = { accept: 'text/html, text/plain, application/xml, text/xml', maxBytes: 1_500_000, signal };
  const read = async (target: string) => {
    const reply = await http(target, options);
    if (reply.status === 200 && /^(?:text\/(?:html|plain|xml)|application\/(?:xhtml\+xml|xml))$/.test(reply.type)) {
      return { text: reply.text };
    }
    const location = reply.location;
    if (reply.status >= 300 && reply.status < 400 && location) {
      const next = evidenceUrl(location).href;
      if (!allowed.has(next)) throw new EvidenceError('UNSAFE_DESTINATION');
      return { next };
    }
    return {};
  };

  const resolver = evidenceUrl(doiUrl);
  if (resolver.origin !== 'https://doi.org' || !/^\/10\.\d{4,9}\/.+/.test(resolver.pathname)) {
    throw new EvidenceError('UNSAFE_DESTINATION');
  }
  let target = resolver.href;
  const seen = new Set<string>();
  for (let hop = 0; hop < 3; hop++) {
    if (seen.has(target)) break;
    seen.add(target);
    const reply = await read(target);
    if (reply.text) return reply.text;
    if (!reply.next) break;
    target = reply.next;
  }
  for (const registeredUrl of [...allowed].slice(0, 3)) {
    if (seen.has(registeredUrl)) continue;
    const reply = await read(registeredUrl);
    if (reply.text) return reply.text;
  }
  return undefined;
}
