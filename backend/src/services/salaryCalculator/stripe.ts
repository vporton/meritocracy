import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { frontendOrigin, priceCents, resultPath } from './input.js';

const sessionId = z.string().regex(/^cs_(?:test|live)_[a-zA-Z0-9]+$/);
const checkoutApi = 'https://api.stripe.com/v1/checkout/sessions';
export const stripeCheckoutOrigin = 'https://checkout.stripe.com';
const stripeSession = z.object({
  id: sessionId,
  mode: z.string(),
  status: z.string().nullable(),
  payment_status: z.string(),
  amount_total: z.number().nullable(),
  currency: z.string().nullable(),
  client_reference_id: z.string().nullable(),
  url: z.url().nullable(),
});

export function stripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_SALARY_WEBHOOK_SECRET);
}

async function stripeRequest(url: string, init?: RequestInit) {
  const secret = process.env.STRIPE_SECRET_KEY;
  if (!secret || !stripeConfigured()) throw new Error('Stripe credentials unavailable');
  const response = await fetch(url, {
    ...init,
    headers: { Authorization: 'Bearer ' + secret, ...init?.headers },
    redirect: 'error',
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error('Stripe request failed with HTTP ' + response.status);
  return stripeSession.parse(await response.json());
}

export async function createSalaryCheckout(order: { id: number; payerEmail: string }, token: string) {
  const returnUrl = frontendOrigin() + resultPath(token);
  const body = new URLSearchParams({
    mode: 'payment',
    'payment_method_types[0]': 'card',
    client_reference_id: String(order.id),
    customer_email: order.payerEmail,
    success_url: returnUrl + '?checkout=returned',
    cancel_url: returnUrl,
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(priceCents),
    'line_items[0][price_data][product_data][name]': 'SciWard recommended salary assessment',
  });
  return stripeRequest(checkoutApi, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': 'salary-' + order.id },
    body,
  });
}

export const retrieveSalaryCheckout = (id: string) => stripeRequest(checkoutApi + '/' + sessionId.parse(id));

export function paidSalaryOrder(session: z.infer<typeof stripeSession>): string | undefined {
  if (session.mode === 'payment' && session.status === 'complete' && session.payment_status === 'paid' &&
      session.currency === 'usd' && session.amount_total === priceCents) return session.client_reference_id ?? undefined;
  return undefined;
}

const eventSchema = z.object({ type: z.string(), data: z.object({ object: z.object({ id: z.string() }) }) });

export function readStripeEvent(raw: string, header: string | undefined) {
  const secret = process.env.STRIPE_SALARY_WEBHOOK_SECRET;
  if (!secret || !raw || !header) return undefined;
  const values = header.split(',').map(value => value.trim().split('=', 2));
  const time = values.find(([key]) => key === 't')?.[1] ?? '';
  if (!/^\d{1,12}$/.test(time) || Math.abs(Date.now() / 1000 - Number(time)) > 300) return undefined;
  const expected = createHmac('sha256', secret).update(time + '.' + raw).digest();
  const valid = values.some(([key, value]) => key === 'v1' && /^[a-f\d]{64}$/i.test(value ?? '') &&
    timingSafeEqual(expected, Buffer.from(value, 'hex')));
  if (!valid) return undefined;
  try {
    return eventSchema.parse(JSON.parse(raw));
  } catch {
    return undefined;
  }
}
