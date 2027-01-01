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
