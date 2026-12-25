import { createHash } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { createOpaqueToken, hashOpaqueToken, timingSafeEqualString } from '../../security/tokens.js';

const apiOrigin = 'https://api.x.com';
const accountHandle = 'salariesscience';
export const salaryXCallbackPath = '/api/admin/salary-x/callback';
const stateKey = 'SALARY_X_OAUTH_PENDING';
const connectionKey = 'SALARY_X_OAUTH_CONNECTION';
const scopes = ['tweet.read', 'tweet.write', 'users.read', 'offline.access'];
export const salaryXStateLifetimeMs = 10 * 60_000;
const expiryBufferMs = 60_000;

const pendingSchema = z.object({
  stateHash: z.string(), browserHash: z.string(), verifier: z.string(), expiresAt: z.number(),
});
const connectionSchema = z.object({
  accessToken: z.string().min(1), refreshToken: z.string().min(1), expiresAt: z.number(),
});
const tokenSchema = z.object({
  access_token: z.string().min(1), refresh_token: z.string().min(1).optional(),
  expires_in: z.number().int().positive(), scope: z.string().optional(),
});
type Connection = z.infer<typeof connectionSchema>;

function readSecret<T>(schema: z.ZodType<T>, value?: string | null): T | undefined {
  if (!value) return undefined;
  try {
    return schema.parse(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function oauthConfig() {
  const clientId = process.env.X_OAUTH2_CLIENT_ID?.trim();
  const clientSecret = process.env.X_OAUTH2_CLIENT_SECRET?.trim();
  const redirectUri = new URL(salaryXCallbackPath, process.env.API_URL || `http://localhost:${process.env.PORT || 3001}`).href;
  return { clientId, clientSecret, redirectUri };
}

export async function salaryXConnectionStatus() {
  const { clientId, redirectUri } = oauthConfig();
  const stored = await prisma.systemSecret.findUnique({ where: { name: connectionKey } });
  return {
    configured: Boolean(clientId),
    connected: Boolean(readSecret(connectionSchema, stored?.value)),
    redirectUri,
  };
}

export async function startSalaryXConnection() {
  const { clientId, redirectUri } = oauthConfig();
  if (!clientId) return undefined;
  const state = createOpaqueToken();
  const browser = createOpaqueToken();
  const verifier = createOpaqueToken();
  const value = JSON.stringify({
    stateHash: hashOpaqueToken(state), browserHash: hashOpaqueToken(browser),
    verifier, expiresAt: Date.now() + salaryXStateLifetimeMs,
  });
  await prisma.systemSecret.upsert({ where: { name: stateKey }, update: { value }, create: { name: stateKey, value } });

  const params = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
    scope: scopes.join(' '), state, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  return { authorizeUrl: 'https://x.com/i/oauth2/authorize?' + params, browser };
}

async function exchangeToken(params: Record<string, string>, previousRefresh?: string): Promise<Connection> {
  const { clientId, clientSecret } = oauthConfig();
  if (!clientId) throw new Error('X OAuth client unavailable');
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (clientSecret) headers.Authorization = 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64');
  const response = await fetch(apiOrigin + '/2/oauth2/token', {
    method: 'POST', headers,
    body: new URLSearchParams(clientSecret ? params : { ...params, client_id: clientId }),
    signal: AbortSignal.timeout(8_000), redirect: 'error',
  });
  if (!response.ok) throw new Error('X token endpoint returned HTTP ' + response.status);
  const token = tokenSchema.parse(await response.json());
  const refreshToken = token.refresh_token ?? previousRefresh;
  const granted = token.scope?.split(/\s+/);
  if (!refreshToken || (granted && !scopes.every(scope => granted.includes(scope)))) {
    throw new Error('X did not grant publishing and offline access');
  }
  return { accessToken: token.access_token, refreshToken, expiresAt: Date.now() + token.expires_in * 1000 };
}

export async function finishSalaryXConnection(
  state: string, browser: string, code: string | undefined,
): Promise<'connected' | 'invalid' | 'denied' | 'wrongAccount' | 'failed'> {
  const row = await prisma.systemSecret.findUnique({ where: { name: stateKey } });
  const pending = readSecret(pendingSchema, row?.value);
  if (!row || !pending || pending.expiresAt <= Date.now() ||
      !timingSafeEqualString(pending.stateHash, hashOpaqueToken(state)) ||
      !timingSafeEqualString(pending.browserHash, hashOpaqueToken(browser))) return 'invalid';

  const claimed = await prisma.systemSecret.deleteMany({ where: { name: stateKey, value: row.value } });
  if (!claimed.count) return 'invalid';
  if (!code) return 'denied';

  try {
    const token = await exchangeToken({
      grant_type: 'authorization_code', code, code_verifier: pending.verifier, redirect_uri: oauthConfig().redirectUri,
    });
    const response = await fetch(apiOrigin + '/2/users/me', {
      headers: { Authorization: 'Bearer ' + token.accessToken },
      signal: AbortSignal.timeout(8_000), redirect: 'error',
    });
    if (!response.ok) return 'failed';
    const { data } = z.object({ data: z.object({ username: z.string() }) }).parse(await response.json());
    if (data.username.toLowerCase() !== accountHandle) return 'wrongAccount';

    const value = JSON.stringify(token);
    await prisma.systemSecret.upsert({
      where: { name: connectionKey }, update: { value }, create: { name: connectionKey, value },
    });
    return 'connected';
  } catch {
    console.warn('Could not complete the salary X OAuth connection');
    return 'failed';
  }
}

export async function getManagedSalaryXToken(): Promise<string | undefined> {
  const stored = await prisma.systemSecret.findUnique({ where: { name: connectionKey } });
  const connection = readSecret(connectionSchema, stored?.value);
  if (!stored || !connection) return undefined;
  if (connection.expiresAt > Date.now() + expiryBufferMs) return connection.accessToken;

  return prisma.$transaction(async tx => {
    // Lock the row during refresh so another worker cannot use the same rotating refresh token.
    await tx.systemSecret.updateMany({ where: { name: connectionKey }, data: { name: connectionKey } });
    const row = await tx.systemSecret.findUnique({ where: { name: connectionKey } });
    const current = readSecret(connectionSchema, row?.value);
    if (!current) return undefined;
    if (current.expiresAt > Date.now() + expiryBufferMs) return current.accessToken;
    const refreshed = await exchangeToken({
      grant_type: 'refresh_token', refresh_token: current.refreshToken,
    }, current.refreshToken);
    await tx.systemSecret.update({ where: { name: connectionKey }, data: { value: JSON.stringify(refreshed) } });
    return refreshed.accessToken;
  }, { timeout: 15_000 });
}
