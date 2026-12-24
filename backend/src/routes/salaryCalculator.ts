import { Router, type Response } from 'express';
import { fixedWindowRateLimit } from '../middleware/rateLimit.js';
import {
  calculatorPath, formatAnnualSalary, frontendOrigin, readSalaryInput, requiresPayment, resultPath,
} from '../services/salaryCalculator/input.js';
import {
  createSalaryOrder, findAwaitingStripeOrder, findSalaryOrder, isConfirmationExpired, queuePaidOrder,
  readOrder, salaryStatus, updateSalaryOrder, type SalaryOrderData,
} from '../services/salaryCalculator/orders.js';
import { html, salaryDocument, salaryForm } from '../services/salaryCalculator/page.js';
import {
  createSalaryCheckout, paidSalaryOrder, readStripeEvent, retrieveSalaryCheckout, stripeConfigured,
} from '../services/salaryCalculator/stripe.js';
import { salaryShareUrl } from '../services/salaryCalculator/x.js';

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
    if (order.retryAfterSeconds !== undefined) res.set('Retry-After', String(order.retryAfterSeconds));
    res.status(429).send(salaryForm(requiresPayment(), order.error, req.body));
    return;
  }
  res.redirect(303, resultPath(order.token));
});

function missing(res: Response) {
  res.status(404).send(salaryDocument('Request unavailable', `<p>This link is invalid or has expired. ${startOver}.</p>`));
}

function requestButton(url: string, label: string) {
  return `<form method="post" action="${url}"><button type="submit">${label}</button></form>`;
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
  if (delivery?.x === 'wrongAccount') {
    return '<p>The X post wasn’t published because the configured account is not @SalariesScience.</p>';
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
      requestButton(url, 'Continue salary request')));
    return;
  }

  if (task.status === salaryStatus.awaitingPayment) {
    const returned = req.query.checkout === 'returned';
    res.send(salaryDocument(returned ? 'Confirming your payment' : 'Stripe Checkout',
      returned ? '<p>Your assessment starts when Stripe confirms the payment.</p>' +
        requestButton(url, 'Check Stripe payment') :
        '<p>Pay $15 USD to start the assessment.</p>' + requestButton(url, 'Open Stripe Checkout')));
    return;
  }

  if (task.status === salaryStatus.complete && order.result?.kind === 'complete') {
    const amount = formatAnnualSalary(BigInt(order.result.annualUsd));
    const email = order.delivery?.email === 'sent'
      ? 'We sent the estimate to your email address.' : 'We could not confirm email delivery. Your result is available here.';
    const testMode = order.result.simulated || (order.delivery && !order.delivery.x);
    const share = testMode ? '' : `<p><a href="${html(salaryShareUrl(order, BigInt(order.result.annualUsd)))}">Share from your X account</a></p>`;
    res.send(salaryDocument(testMode ? 'Test salary estimate' : 'Recommended annual salary',
      `<p class="amount">${html(amount)} USD</p><p>${email}</p>${publicationStatus(order)}${share}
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
    // Preserve confirmation links sent by previous releases.
    await updateSalaryOrder(task, order, { status: order.paymentRequired ? salaryStatus.awaitingPayment : salaryStatus.queued });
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
    res.status(503).send(salaryDocument('Stripe Checkout unavailable', requestButton(url, 'Try again')));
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
