import { Router, type Response } from 'express';
import { fixedWindowRateLimit } from '../middleware/rateLimit.js';
import emailService from '../services/EmailService.js';
import {
  calculatorPath, consentText, formatAnnualSalary, frontendOrigin, readSalaryInput, requiresPayment, resultPath,
} from '../services/salaryCalculator/input.js';
import {
  confirmSalaryOrder, createSalaryOrder, findAwaitingStripeOrder, findSalaryOrder, isConfirmationExpired, queuePaidOrder,
  readOrder, salaryStatus, updateSalaryOrder, type SalaryOrderData,
} from '../services/salaryCalculator/orders.js';
import { html, salaryDocument, salaryForm } from '../services/salaryCalculator/page.js';
import {
  createSalaryCheckout, paidSalaryOrder, readStripeEvent, retrieveSalaryCheckout, stripeConfigured,
} from '../services/salaryCalculator/stripe.js';
import { findXOptIn } from '../services/salaryCalculator/x.js';

const router = Router();
const limitSubmission = fixedWindowRateLimit({ name: 'salary-calculator-submit', max: 60, windowMs: 60_000 });
const limitConfirmation = fixedWindowRateLimit({ name: 'salary-calculator-confirm', max: 60, windowMs: 60_000 });
const contact = '<a href="https://science-dao.org/contact/">Contact SciWard</a>';
const startOver = `<a href="${calculatorPath}">Start a new request</a>`;

router.use((req, res, next) => {
  // Native form POSTs need their Origin, while private request paths should stay out of Referer.
  res.set('Referrer-Policy', 'strict-origin');
  if (!['GET', 'HEAD'].includes(req.method) || req.path !== '/') {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
  }
  if (req.method === 'POST' && req.path !== '/stripe/webhook') {
    const origin = req.get('origin');
    if (origin && origin !== frontendOrigin()) {
      res.status(403).send(salaryDocument('Request blocked', '<p>Submit this form from the SciWard salary calculator.</p>'));
      return;
    }
  }
  next();
});

router.get('/', (_req, res) => res.send(salaryForm(requiresPayment())));

router.post('/', limitSubmission, async (req, res) => {
  const validated = readSalaryInput(req.body);
  if (!validated.input) {
    res.status(400).send(salaryForm(requiresPayment(), validated.error, req.body));
    return;
  }
  if (requiresPayment() && !stripeConfigured()) {
    res.status(503).send(salaryForm(true, 'Stripe Checkout is temporarily unavailable.', req.body));
    return;
  }
  const order = await createSalaryOrder(validated.input);
  if (!order.task || !order.token) {
    res.status(429).send(salaryForm(requiresPayment(), order.error, req.body));
    return;
  }
  const task = order.task;
  const data = readOrder(task);
  try {
    await emailService.sendSalaryCalculatorEmail(validated.input.payerEmail, 'Confirm your SciWard salary request',
      'Open this link and confirm your request to calculate a recommended annual salary:\n\n' +
      frontendOrigin() + resultPath(order.token) + '\n\nThis link expires for confirmation in 24 hours.');
  } catch (error) {
    const smtpError = error as { code?: string; responseCode?: number } | undefined;
    const code = typeof smtpError?.code === 'string' && /^[A-Z0-9_]{1,30}$/.test(smtpError.code)
      ? smtpError.code : 'UNKNOWN';
    const reply = Number.isInteger(smtpError?.responseCode) ? smtpError?.responseCode : undefined;
    console.warn('Salary confirmation email failed', { taskId: task.id, code, smtpResponseCode: reply });
    await updateSalaryOrder(task, { ...data, confirmationEmail: 'failed' }, {});
    res.status(503).send(salaryForm(data.paymentRequired,
      'We could not send your confirmation email. You can try submitting the form again.', req.body));
    return;
  }
  await updateSalaryOrder(task, { ...data, confirmationEmail: 'sent' }, {});

  res.status(202).send(salaryDocument('Check your email',
    '<p>Open the confirmation link we sent to your email address to continue.</p>'));
});

function missing(res: Response) {
  res.status(404).send(salaryDocument('Request unavailable', `<p>This link is invalid or has expired. ${startOver}.</p>`));
}

function confirmationButton(url: string, label: string, allowWithoutMention = false) {
  return `<form method="post" action="${url}">
    <button type="submit">${label}</button>
    ${allowWithoutMention ? '<button type="submit" name="xMention" value="skip">Continue without an X mention</button>' : ''}
  </form>`;
}

function publicationStatus(order: SalaryOrderData) {
  const delivery = order.delivery;
  if (delivery?.postId) {
    return `<p><a href="https://x.com/i/web/status/${html(delivery.postId)}">View the public post on X</a></p>`;
  }
  // Older test requests left the X status blank.
  if (delivery?.x === 'testMode' || (delivery && !delivery.x)) {
    return '<p>This is a test estimate. Test estimates aren’t published on X.</p>';
  }
  if (delivery?.x === 'notConfigured') {
    return '<p>The X post wasn’t published because SciWard’s X posting credentials are missing.</p>';
  }
  if (delivery?.x === 'rejected') {
    return `<p>X rejected the post. ${contact} for help.</p>`;
  }
  return `<p>We could not confirm publication on X. ${contact} for help.</p>`;
}

router.get('/requests/:token', async (req, res) => {
  const task = await findSalaryOrder(req.params.token);
  if (!task) return missing(res);
  const order = readOrder(task);
  const url = resultPath(req.params.token);

  if (task.status === salaryStatus.unconfirmed) {
    if (isConfirmationExpired(task)) return missing(res);
    res.send(salaryDocument('Confirm your salary request',
      `<p>${order.paymentRequired ? 'The assessment costs $15 USD. You can pay through Stripe after confirming.' :
        'Your assessment is free. Confirm to start researching the public work.'}</p>` +
      confirmationButton(url, 'Confirm salary request', Boolean(order.xHandle))));
    return;
  }

  if (task.status === salaryStatus.awaitingPayment) {
    const returned = req.query.checkout === 'returned';
    res.send(salaryDocument(returned ? 'Confirming your payment' : 'Stripe Checkout',
      returned ? '<p>Your assessment starts when Stripe confirms the payment.</p>' +
        confirmationButton(url, 'Check Stripe payment') :
        '<p>Pay $15 USD to start the assessment.</p>' + confirmationButton(url, 'Open Stripe Checkout')));
    return;
  }

  if (task.status === salaryStatus.complete && order.result?.kind === 'complete') {
    const amount = formatAnnualSalary(BigInt(order.result.annualUsd));
    const email = order.delivery?.email === 'sent'
      ? 'We sent the estimate to your email address.' : 'We could not confirm email delivery. Your result is available here.';
    const testMode = order.result.simulated || (order.delivery && !order.delivery.x);
    res.send(salaryDocument(testMode ? 'Test salary estimate' : 'Recommended annual salary',
      `<p class="amount">${html(amount)} USD</p><p>${email}</p>${publicationStatus(order)}
      <p><a href="/connect">Register for free with SciWard</a></p>`));
    return;
  }
  if (task.status === salaryStatus.noRecommendation || task.status === salaryStatus.failed) {
    const reason = task.status === salaryStatus.noRecommendation
      ? 'SciWard could not make a recommendation from the attributable public work available for this request.'
      : 'SciWard could not complete this salary assessment.';
    res.send(salaryDocument('Salary recommendation unavailable',
      `<p>${reason}</p><p>SciWard publishes on X when a salary estimate is available.</p><p>${contact} or <a href="/connect">register for free</a>.</p>`));
    return;
  }
  res.send(salaryDocument('Salary assessment in progress',
    `<p>We’ll email your result when the assessment is ready. This page will show the X publication status.</p><p><a href="${url}">Check status</a></p>`));
});

router.post('/requests/:token', limitConfirmation, async (req, res) => {
  const { token } = req.params;
  if (typeof token !== 'string') return missing(res);
  let task = await findSalaryOrder(token);
  if (!task) return missing(res);
  const url = resultPath(token);
  let order = readOrder(task);

  if (task.status === salaryStatus.unconfirmed) {
    if (isConfirmationExpired(task)) return missing(res);
    if (req.body?.xMention === 'skip') {
      order.xHandle = null;
      order.xConsentPostId = null;
    } else if (order.xHandle) {
      let postId: string | undefined;
      try {
        postId = await findXOptIn(order.xHandle);
      } catch {
        res.status(503).send(salaryDocument('X opt-in could not be checked',
          '<p>The X opt-in check is unavailable. You can retry or continue with this request.</p>' +
          confirmationButton(url, 'Retry X check', true)));
        return;
      }
      if (!postId) {
        res.status(422).send(salaryDocument('X opt-in needed',
          `<p>Ask the owner of @${html(order.xHandle)} to publish this exact text from their public account.</p>
          <p><q>${html(consentText)}</q></p>` + confirmationButton(url, 'Check for opt-in', true)));
        return;
      }
      order.xConsentPostId = postId;
    }
    if (!await confirmSalaryOrder(task, order)) {
      res.status(409).send(salaryDocument('X opt-in already used', `<p>Ask the account owner to publish a new opt-in post.</p>` + confirmationButton(url, 'Check for opt-in', true)));
      return;
    }
    task = await findSalaryOrder(token);
    if (!task) return missing(res);
    order = readOrder(task);
  }

  if (task.status !== salaryStatus.awaitingPayment) {
    res.redirect(303, url);
    return;
  }
  try {
    if (!order.stripeSessionId && isConfirmationExpired(task)) return missing(res);
    const session = order.stripeSessionId
      ? await retrieveSalaryCheckout(order.stripeSessionId)
      : await createSalaryCheckout({ id: task.id, payerEmail: order.payerEmail }, token);
    if (session.client_reference_id !== String(task.id)) throw new Error('Checkout reference mismatch');
    if (!order.stripeSessionId) {
      const saved = await updateSalaryOrder(task, { ...order, stripeSessionId: session.id }, {});
      if (!saved) {
        res.redirect(303, url);
        return;
      }
    }
    const paidOrder = paidSalaryOrder(session);
    if (paidOrder) {
      // Server-side recovery if the return page arrives before the webhook.
      await queuePaidOrder(paidOrder, session.id);
      res.redirect(303, url);
      return;
    }
    if (session.status === 'expired') return missing(res);
    if (session.status !== 'open' || !session.url) throw new Error('Checkout unavailable');
    const checkout = new URL(session.url);
    if (checkout.origin !== 'https://checkout.stripe.com' || checkout.username || checkout.password) {
      throw new Error('Unexpected Checkout URL');
    }
    res.send(salaryDocument('Pay $15 USD through Stripe',
      `<p>Your assessment starts after Stripe confirms your payment.</p><p><a class="button" href="${html(checkout.href)}">Continue to Stripe</a></p>`));
  } catch {
    console.warn('Salary checkout failed for task', task.id);
    res.status(503).send(salaryDocument('Stripe Checkout unavailable', confirmationButton(url, 'Try again')));
  }
});

router.post('/stripe/webhook', async (req, res) => {
  const event = readStripeEvent((req as typeof req & { rawBody?: string }).rawBody ?? '', req.get('stripe-signature'));
  if (!event) {
    res.sendStatus(400);
    return;
  }
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    if (!/^cs_(?:test|live)_[a-zA-Z0-9]+$/.test(event.data.object.id)) {
      res.sendStatus(400);
      return;
    }
    const task = await findAwaitingStripeOrder(event.data.object.id);
    if (task) {
      const session = await retrieveSalaryCheckout(event.data.object.id);
      const orderId = paidSalaryOrder(session);
      if (orderId === String(task.id)) await queuePaidOrder(orderId, session.id);
    }
  }
  res.sendStatus(200);
});

export default router;
