import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import { prisma } from '../../src/lib/prisma.js';
import emailService from '../../src/services/EmailService.js';
import auth from '../../src/routes/auth.js';
import { hashOpaqueToken } from '../../src/security/tokens.js';

test('Returning email sign-in and OAuth ticket redemption require single-use proof', async t => {
  const app = express().use(express.json()).use('/api/auth', auth);
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    server.close();
    await prisma.$disconnect();
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = new URL(process.env.FRONTEND_URL || 'http://localhost:5173').origin;
  const post = (path: string, body: object, cookie = '') => fetch(
    `http://127.0.0.1:${address.port}/api/auth/${path}`, {
      method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  const email = randomUUID() + '@example.org';
  const user = await prisma.user.create({
    data: { email, emailVerified: true, emails: { create: { email, verified: true } } },
  });
  try {
    let token = '';
    t.mock.method(emailService, 'sendVerificationEmail', async (recipient: string, link: string, id: number) => {
      assert.equal(recipient, email);
      assert.equal(id, user.id);
      token = link;
      await prisma.emailVerificationToken.create({
        data: { userId: id, email, token: hashOpaqueToken(link), expiresAt: new Date(Date.now() + 60000) },
      });
      return true;
    });
    const start = await post('register/email', { email });
    assert.equal(start.status, 200);
    const data = await start.json();
    assert.ok(data.requiresVerification && token);
    assert.ok(!data.user && !data.session);
    assert.equal(await prisma.session.count({ where: { userId: user.id } }), 0);
    assert.equal((await (await post('verify/email', { token })).json()).user.id, user.id);
    assert.equal((await post('verify/email', { token })).status, 400);

    const ticket = randomUUID();
    await prisma.session.create({
      data: { userId: user.id, token: 'oauth:' + hashOpaqueToken('github:' + ticket), expiresAt: new Date(Date.now() + 60000) },
    });
    const cookie = 'sciward_ticket=' + ticket;
    assert.equal((await post('oauth/orcid/finish', {}, cookie)).status, 401);
    const results = await Promise.all([post('oauth/github/finish', {}, cookie), post('oauth/github/finish', {}, cookie)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 401]);
    const success = await results.find(r => r.ok)!.json();
    assert.equal(success.user.id, user.id);
    assert.ok(success.session.token);
  } finally {
    await prisma.user.delete({ where: { id: user.id } });
  }
});

test('Legacy GitHub login sends one recovery email and binds the ID only after account proof', async t => {
  const server = express().use(express.json()).use('/api/auth', auth).listen(0, '127.0.0.1');
  const original = process.env;
  process.env = { ...original, GITHUB_CLIENT_ID: 'test', GITHUB_CLIENT_SECRET: 'mock',
    OAUTH_STATE_SECRET: randomUUID(), API_URL: 'https://api.example.org' };
  t.after(async () => {
    process.env = original;
    server.close();
    await prisma.$disconnect();
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/auth`;
  const login = randomUUID();
  const id = Date.now();
  const email = login + '@example.org';
  const user = await prisma.user.create({
    data: { githubHandle: login, emails: { create: { email, verified: true } } },
  });
  try {
    const request = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'mock' });
      assert.equal(url, 'https://api.github.com/user');
      return Response.json({ login, id });
    });
    let token = '';
    const send = t.mock.method(emailService, 'sendVerificationEmail', async (recipient: string, secret: string, userId: number) => {
      assert.equal(recipient, email);
      assert.equal(userId, user.id);
      token = secret;
      await prisma.emailVerificationToken.create({
        data: { userId, email, token: hashOpaqueToken(secret), expiresAt: new Date(Date.now() + 60000) },
      });
      return true;
    });
    let proof = '';
    async function connect(bearer?: string) {
      const start = await request(base + '/oauth/github/start', {
        method: 'POST', headers: bearer ? { authorization: 'Bearer ' + bearer } : {},
      });
      const cookie = start.headers.get('set-cookie')!.split(';')[0];
      const state = new URL((await start.json()).authorizationUrl).searchParams.get('state');
      const result = await request(base + '/github/callback?code=mock&state=' + state, {
        redirect: 'manual', headers: { cookie },
      });
      assert.equal(result.status, 303);
      proof = result.headers.getSetCookie().find(value => value.startsWith('sciward_github='))?.split(';')[0] ?? '';
      return new URL(result.headers.get('location')!).searchParams.get('oauthError');
    }
    assert.equal(await connect(), 'check-email');
    assert.equal(await connect(), 'check-email');
    assert.equal(send.mock.callCount(), 1);
    assert.equal(await prisma.session.count({ where: { userId: user.id } }), 0);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).githubAccountId, null);
    assert.ok(proof);
    const verify = await request(base + '/verify/email', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: proof }, body: JSON.stringify({ token }),
    });
    const signedIn = await verify.json();
    assert.equal(signedIn.user.githubAccountId, String(id));
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).githubAccountId, String(id));
    assert.equal(await connect(), null);
    assert.equal(send.mock.callCount(), 1);
    // Reverse order: a signed-in owner can verify a legacy connection directly.
    await prisma.user.update({ where: { id: user.id }, data: { githubAccountId: null } });
    assert.equal(await connect(signedIn.session.token), null);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).githubAccountId, String(id));
    assert.equal(send.mock.callCount(), 1);
  } finally {
    await prisma.user.delete({ where: { id: user.id } });
  }
});
