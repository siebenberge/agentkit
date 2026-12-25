import { beforeEach, describe, expect, it } from 'vitest';

import { memoryAdapter } from './adapters/memory';
import { createSubscriptions } from './engine';
import {
  addIntervals,
  endOfZurichDay,
  nextPeriodEnd,
  zurichDayKey,
} from './periods';
import type {
  ChargeResult,
  CreateHostedPaymentParams,
  PaymentProvider,
  ProviderEvent,
} from './provider';
import { computeTotals, grossAmount } from './tax';
import type { Coupon, Plan, SubscriptionEvent } from './types';

const plans: Plan[] = [
  {
    id: 'free',
    name: 'Free',
    features: [],
    limits: { emails: 100 },
    prices: {},
  },
  {
    id: 'basic',
    name: 'Basic',
    features: ['newsletter'],
    limits: { emails: 1000 },
    prices: {
      month: { amount: 1000, currency: 'CHF' },
      year: { amount: 10000, currency: 'CHF' },
    },
  },
  {
    id: 'pro',
    name: 'Pro',
    features: ['newsletter', 'automation'],
    limits: { emails: null },
    prices: {
      month: { amount: 3000, currency: 'CHF' },
      year: { amount: 30000, currency: 'CHF' },
    },
  },
  {
    id: 'trial',
    name: 'Trial plan',
    features: ['newsletter'],
    limits: {},
    trialDays: 14,
    prices: { month: { amount: 2000, currency: 'CHF' } },
  },
];

const urls = { successUrl: 'https://app/ok', cancelUrl: 'https://app/cancel' };

function fakeProvider() {
  const hosted: CreateHostedPaymentParams[] = [];
  const charges: { token: string; amount: number; referenceId: string }[] = [];
  const results: ChargeResult[] = [];
  const statuses: (
    | Awaited<ReturnType<NonNullable<PaymentProvider['getTransactionStatus']>>>
    | Error
  )[] = [];
  let tx = 0;

  const provider: PaymentProvider = {
    id: 'fake',
    createHostedPayment(params) {
      hosted.push(params);
      return Promise.resolve({
        url: `https://pay/${hosted.length}`,
        reference: `gw_${hosted.length}`,
      });
    },
    chargeToken(params) {
      charges.push(params);
      return Promise.resolve(
        results.shift() ?? { status: 'succeeded', transactionId: `tx_${++tx}` },
      );
    },
    getTransactionStatus() {
      const status = statuses.shift() ?? 'pending';
      return status instanceof Error
        ? Promise.reject(status)
        : Promise.resolve(status);
    },
    async parseWebhook(request) {
      return (await request.json()) as ProviderEvent[];
    },
  };

  return { provider, hosted, charges, results, statuses };
}

function setup(
  overrides: Partial<Parameters<typeof createSubscriptions>[0]> = {},
) {
  const database = memoryAdapter();
  const fake = fakeProvider();
  const events: SubscriptionEvent[] = [];
  const clock = { now: new Date('2026-01-31T10:00:00.000Z') };
  let id = 0;

  const subs = createSubscriptions({
    database,
    provider: fake.provider,
    plans,
    defaultPlanId: 'free',
    tax: { rateBps: 810 },
    now: () => new Date(clock.now),
    generateId: () =>
      `00000000-0000-4000-8000-${String(++id).padStart(12, '0')}`,
    onEvent: (event) => {
      events.push(event);
    },
    ...overrides,
  });

  const advance = (days: number) => {
    clock.now = new Date(clock.now.getTime() + days * 24 * 60 * 60 * 1000);
  };

  const webhook = (body: ProviderEvent[]) =>
    subs.handleWebhook(
      new Request('https://app/webhook', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    );

  return { subs, database, ...fake, events, clock, advance, webhook };
}

/** Subscribes with a card and completes the hosted checkout. */
async function subscribeWithCard(
  ctx: ReturnType<typeof setup>,
  planId = 'basic',
  interval: 'month' | 'year' = 'month',
) {
  await ctx.subs.upsertCustomer({
    externalId: 'acc_1',
    email: 'kasse@verein.ch',
    name: 'FC Test',
  });

  const result = await ctx.subs.subscribe({
    externalId: 'acc_1',
    planId,
    interval,
    collectionMethod: 'charge_automatically',
    urls,
  });

  expect(result.type).toBe('redirect');

  const payment = ctx.hosted.at(-1)!;

  const response = await ctx.webhook([
    {
      type: 'payment_method.saved',
      referenceId: payment.referenceId,
      token: 'tok_1',
      details: { brand: 'visa', last4: '4242', expiry: '12/30' },
    },
    ...(payment.mode === 'charge_and_save'
      ? [
          {
            type: 'payment.succeeded' as const,
            referenceId: payment.referenceId,
            transactionId: 'tx_first',
            amount: payment.amount,
            currency: payment.currency,
          },
        ]
      : []),
  ]);

  expect(response.status).toBe(200);
}

describe('periods', () => {
  it('dates invoice numbers in Zurich, not in UTC', async () => {
    // 00:30 on 15 October in Zurich
    expect(zurichDayKey(new Date('2026-10-14T22:30:00Z'))).toBe('20261015');

    const { subs, clock } = setup();
    clock.now = new Date('2026-10-14T22:30:00Z');
    await subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'kasse@verein.ch',
      name: 'FC Test',
    });
    await subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
    });

    const [invoice] = (await subs.getOverview('acc_1')).invoices;
    expect(invoice?.number).toMatch(/^INV-20261015-/);
  });

  it('clamps month ends without drifting', () => {
    // 11:00 in Zurich; summer time from 29.03.2026 keeps 11:00 (09:00 UTC)
    const anchor = new Date('2026-01-31T10:00:00.000Z');

    expect(addIntervals(anchor, 'month', 1).toISOString()).toBe(
      '2026-02-28T10:00:00.000Z',
    );
    expect(addIntervals(anchor, 'month', 2).toISOString()).toBe(
      '2026-03-31T09:00:00.000Z',
    );
    expect(addIntervals(anchor, 'year', 1).toISOString()).toBe(
      '2027-01-31T10:00:00.000Z',
    );
    expect(
      nextPeriodEnd(
        anchor,
        'month',
        new Date('2026-02-28T10:00:00.000Z'),
      ).toISOString(),
    ).toBe('2026-03-31T09:00:00.000Z');
    expect(
      nextPeriodEnd(
        anchor,
        'month',
        new Date('2026-09-15T00:00:00.000Z'),
      ).toISOString(),
    ).toBe('2026-09-30T09:00:00.000Z');
  });

  it('counts periods on the Zurich calendar', () => {
    // bought on 01.07.2026 at 00:30 in Zurich = 30.06. 22:30 UTC
    const anchor = new Date('2026-06-30T22:30:00.000Z');
    const zurichDay = (date: Date) =>
      date.toLocaleDateString('de-CH', { timeZone: 'Europe/Zurich' });

    expect(
      [1, 2, 3, 4, 5].map((n) => zurichDay(addIntervals(anchor, 'month', n))),
    ).toEqual(['1.8.2026', '1.9.2026', '1.10.2026', '1.11.2026', '1.12.2026']);
  });

  it('ends a payment term with the Zurich due day', () => {
    expect(
      endOfZurichDay(new Date('2026-10-15T08:00:00.000Z'), 30).toISOString(),
    ).toBe('2026-11-14T22:59:59.999Z');
    // across the switch to summer time: still 30 calendar days
    expect(
      endOfZurichDay(new Date('2026-03-01T23:30:00.000Z'), 30).toISOString(),
    ).toBe('2026-04-01T21:59:59.999Z');
    // and back to winter time (25.10.2026 has 25 hours)
    expect(
      endOfZurichDay(new Date('2026-10-24T22:30:00.000Z'), 0).toISOString(),
    ).toBe('2026-10-25T22:59:59.999Z');
    expect(
      endOfZurichDay(new Date('2026-10-01T10:00:00.000Z'), 30).toISOString(),
    ).toBe('2026-10-31T22:59:59.999Z');
  });

  it('computes inclusive and exclusive tax', () => {
    expect(computeTotals(10810, { rateBps: 810 })).toEqual({
      subtotal: 10000,
      tax: 810,
      total: 10810,
      taxRateBps: 810,
    });
    expect(computeTotals(10000, { rateBps: 810, inclusive: false }).total).toBe(
      10810,
    );
    // what the portal shows for a plan price
    expect(grossAmount(20000, { rateBps: 810, inclusive: false })).toBe(21620);
    expect(grossAmount(20000, { rateBps: 810 })).toBe(20000);
    expect(grossAmount(20000, null)).toBe(20000);
  });
});

describe('customers', () => {
  it('keeps the address when none is passed and removes it with null', async () => {
    const { subs } = setup();
    const address = {
      line1: 'Bahnhofstrasse 1',
      postalCode: '8001',
      city: 'Zürich',
      country: 'CH',
    };

    await subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'kasse@verein.ch',
      name: 'FC Test',
      address,
    });
    const kept = await subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'kasse@verein.ch',
      name: 'FC Test',
    });
    const removed = await subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'kasse@verein.ch',
      name: 'FC Test',
      address: null,
    });

    expect(kept.address).toEqual(address);
    expect(removed.address).toBeNull();
  });
});

describe('card subscriptions', () => {
  let ctx: ReturnType<typeof setup>;

  beforeEach(() => {
    ctx = setup();
  });

  it('activates after the hosted checkout and unlocks the plan', async () => {
    expect((await ctx.subs.getEntitlements('acc_1')).planId).toBe('free');

    await subscribeWithCard(ctx);

    const overview = await ctx.subs.getOverview('acc_1');

    expect(ctx.hosted[0]).toMatchObject({
      mode: 'charge_and_save',
      amount: 1000,
    });
    expect(overview.subscription?.status).toBe('active');
    expect(overview.paymentMethod).toMatchObject({
      token: 'tok_1',
      last4: '4242',
    });
    expect(overview.invoices[0]).toMatchObject({
      status: 'paid',
      total: 1000,
      tax: 75,
      subtotal: 925,
    });
    expect(await ctx.subs.hasFeature('acc_1', 'newsletter')).toBe(true);
    expect(await ctx.subs.getLimit('acc_1', 'emails')).toBe(1000);
    expect(ctx.events.map((e) => e.type)).toEqual([
      'payment_method.updated',
      'subscription.activated',
      'invoice.paid',
    ]);
  });

  it('handles duplicate webhooks idempotently', async () => {
    await subscribeWithCard(ctx);
    const payment = ctx.hosted[0]!;

    await ctx.webhook([
      {
        type: 'payment.succeeded',
        referenceId: payment.referenceId,
        transactionId: 'tx_first',
        amount: payment.amount,
        currency: 'CHF',
      },
    ]);

    expect(ctx.database.tables.invoice).toHaveLength(1);
    expect(ctx.events.filter((e) => e.type === 'invoice.paid')).toHaveLength(1);
  });

  it('activates nothing for a payment that does not match the invoice', async () => {
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'charge_automatically',
      urls,
    });

    const response = await ctx.webhook([
      {
        type: 'payment.succeeded',
        referenceId: ctx.hosted[0]!.referenceId,
        transactionId: 'tx_x',
        amount: 1,
        currency: 'CHF',
      },
    ]);

    expect(response.status).toBe(200);
    expect((await ctx.subs.getOverview('acc_1')).subscription).toBeNull();
    expect(ctx.events.at(-1)).toMatchObject({
      type: 'payment.unexpected',
      reason: 'amount_mismatch',
      transactionId: 'tx_x',
      amount: 1,
      customer: { externalId: 'acc_1' },
    });
    // the checkout can still be paid with the right amount
    expect(ctx.database.tables.checkout[0]?.status).toBe('open');
  });

  it('charges the token at every renewal, exactly once', async () => {
    await subscribeWithCard(ctx);

    ctx.advance(31);
    await Promise.all([ctx.subs.runDue(), ctx.subs.runDue()]);
    await ctx.subs.runDue();

    const overview = await ctx.subs.getOverview('acc_1');

    expect(ctx.charges).toHaveLength(1);
    expect(ctx.charges[0]).toMatchObject({ token: 'tok_1', amount: 1000 });
    expect(overview.invoices).toHaveLength(2);
    expect(
      overview.invoices.every((invoice) => invoice.status === 'paid'),
    ).toBe(true);
    expect(overview.subscription?.currentPeriodEnd.getTime()).toBeGreaterThan(
      ctx.clock.now.getTime(),
    );
  });

  it('runs dunning: past_due → retries → unpaid → recovers with a new card', async () => {
    await subscribeWithCard(ctx);
    ctx.results.push(
      { status: 'failed', error: 'insufficient funds', retryable: true },
      { status: 'failed', error: 'insufficient funds', retryable: true },
      { status: 'failed', error: 'insufficient funds', retryable: true },
      { status: 'failed', error: 'insufficient funds', retryable: true },
    );

    ctx.advance(31);
    await ctx.subs.runDue();

    let overview = await ctx.subs.getOverview('acc_1');
    expect(overview.subscription?.status).toBe('past_due');
    // grace: the plan stays unlocked while past_due
    expect(overview.entitlements.planId).toBe('basic');

    for (const days of [1, 3, 5]) {
      ctx.advance(days);
      await ctx.subs.runDue();
    }

    overview = await ctx.subs.getOverview('acc_1');
    expect(ctx.charges).toHaveLength(4);
    expect(overview.subscription?.status).toBe('unpaid');
    expect(overview.entitlements.planId).toBe('free');

    const failed = ctx.events.filter(
      (e) => e.type === 'invoice.payment_failed',
    );
    expect(failed.map((e) => 'final' in e && e.final)).toEqual([
      false,
      false,
      false,
      true,
    ]);

    // plan changes are blocked until the invoice is settled
    await expect(
      ctx.subs.changePlan({
        externalId: 'acc_1',
        planId: 'pro',
        interval: 'month',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });

    await ctx.subs.updatePaymentMethod({ externalId: 'acc_1', urls });
    const payment = ctx.hosted.at(-1)!;
    expect(payment).toMatchObject({ mode: 'charge_and_save', amount: 1000 });

    await ctx.webhook([
      {
        type: 'payment_method.saved',
        referenceId: payment.referenceId,
        token: 'tok_2',
        details: { brand: 'mastercard', last4: '1111', expiry: '01/31' },
      },
      {
        type: 'payment.succeeded',
        referenceId: payment.referenceId,
        transactionId: 'tx_late',
        amount: 1000,
        currency: 'CHF',
      },
    ]);

    overview = await ctx.subs.getOverview('acc_1');
    expect(overview.subscription?.status).toBe('active');
    expect(overview.paymentMethod?.token).toBe('tok_2');
    // the late payment buys a full period from now
    expect(overview.subscription?.currentPeriodStart.toISOString()).toBe(
      ctx.clock.now.toISOString(),
    );
    expect(
      ctx.database.tables.paymentMethod.filter((pm) => pm.status === 'active'),
    ).toHaveLength(1);
  });

  it('postpones charges while the provider is unavailable, without dunning', async () => {
    await subscribeWithCard(ctx);
    ctx.results.push({ status: 'error', error: 'HTTP 429', notCharged: true });

    ctx.advance(31);
    const first = await ctx.subs.runDue();

    expect(first.postponed).toBe(1);
    let overview = await ctx.subs.getOverview('acc_1');
    expect(overview.subscription?.status).toBe('active');
    expect(overview.invoices[0]).toMatchObject({
      status: 'open',
      attemptCount: 0,
    });
    expect(ctx.events.some((e) => e.type === 'invoice.payment_failed')).toBe(
      false,
    );

    ctx.advance(0.05); // > 1 hour
    await ctx.subs.runDue();

    overview = await ctx.subs.getOverview('acc_1');
    expect(
      overview.invoices.every((invoice) => invoice.status === 'paid'),
    ).toBe(true);
  });

  it('waits a lease before charging again after an unanswered charge', async () => {
    await subscribeWithCard(ctx);
    // a timeout / 5xx: the charge may have gone through
    ctx.results.push({ status: 'error', error: 'HTTP 503' });

    ctx.advance(31);
    expect((await ctx.subs.runDue()).postponed).toBe(1);
    expect(ctx.charges).toHaveLength(1);

    ctx.advance(0.05); // > 1 hour: its webhook may still come
    await ctx.subs.runDue();
    expect(ctx.charges).toHaveLength(1);

    ctx.advance(0.25); // > 6 hours
    await ctx.subs.runDue();
    expect(ctx.charges).toHaveLength(2);
    expect(
      (await ctx.subs.getOverview('acc_1')).invoices.every(
        (invoice) => invoice.status === 'paid',
      ),
    ).toBe(true);
  });

  it('postpones the status check of a pending charge during an outage', async () => {
    await subscribeWithCard(ctx);
    ctx.results.push({ status: 'pending', transactionId: 'tx_pending' });

    ctx.advance(31);
    await ctx.subs.runDue();

    // lease expired, provider down while asking for the final state
    ctx.statuses.push(new Error('HTTP 503'), 'succeeded');
    ctx.advance(0.3);
    const outage = await ctx.subs.runDue();

    expect(outage.postponed).toBe(1);
    let overview = await ctx.subs.getOverview('acc_1');
    expect(overview.invoices[0]).toMatchObject({
      status: 'open',
      attemptCount: 1,
    });

    ctx.advance(0.05); // > 1 hour
    await ctx.subs.runDue();

    overview = await ctx.subs.getOverview('acc_1');
    expect(ctx.charges).toHaveLength(1);
    expect(
      overview.invoices.every((invoice) => invoice.status === 'paid'),
    ).toBe(true);
  });

  it('never charges again while a pending charge cannot be checked', async () => {
    // a provider without status check: only the webhook settles a charge
    delete (ctx.provider as Partial<PaymentProvider>).getTransactionStatus;
    await subscribeWithCard(ctx);
    ctx.results.push({ status: 'pending', transactionId: 'tx_pending' });

    ctx.advance(31);
    await ctx.subs.runDue();
    expect(ctx.charges).toHaveLength(1);

    // the lease runs out twice without an answer
    ctx.advance(0.3);
    await ctx.subs.runDue();
    ctx.advance(0.3);
    await ctx.subs.runDue();

    expect(ctx.charges).toHaveLength(1);

    const charge = ctx.charges[0]!;
    await ctx.webhook([
      {
        type: 'payment.succeeded',
        referenceId: charge.referenceId,
        transactionId: 'tx_pending',
        amount: charge.amount,
        currency: 'CHF',
      },
    ]);

    const overview = await ctx.subs.getOverview('acc_1');
    expect(
      overview.invoices.every((invoice) => invoice.status === 'paid'),
    ).toBe(true);
  });

  it('activates only one of two concurrently paid card checkouts', async () => {
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });

    const subscribe = () =>
      ctx.subs.subscribe({
        externalId: 'acc_1',
        planId: 'basic',
        interval: 'month',
        collectionMethod: 'charge_automatically',
        urls,
      });

    // two tabs: both subscriptions are `incomplete`, neither blocks the other
    await subscribe();
    await subscribe();

    for (const [index, payment] of ctx.hosted.entries()) {
      await ctx.webhook([
        {
          type: 'payment.succeeded',
          referenceId: payment.referenceId,
          transactionId: `tx_${index}`,
          amount: payment.amount,
          currency: payment.currency,
        },
      ]);
    }

    const live = ctx.database.tables.subscription.filter((s) =>
      ['active', 'trialing', 'past_due', 'unpaid'].includes(s.status),
    );

    expect(live).toHaveLength(1);
  });

  it('postpones dunning only once for an online payment that is not made', async () => {
    await subscribeWithCard(ctx);
    ctx.results.push({
      status: 'failed',
      error: 'insufficient funds',
      retryable: true,
    });

    ctx.advance(31);
    await ctx.subs.runDue();

    const invoice = ctx.database.tables.invoice.find(
      (row) => row.status === 'open',
    )!;
    const retryAt = invoice.nextAttemptAt!.getTime();

    await ctx.subs.payInvoice({
      externalId: 'acc_1',
      invoiceId: invoice.id,
      urls,
    });
    const paused = ctx.database.tables.invoice.find(
      (row) => row.id === invoice.id,
    )!.nextAttemptAt!;
    expect(paused.getTime()).toBe(retryAt);

    ctx.advance(1);
    await ctx.subs.payInvoice({
      externalId: 'acc_1',
      invoiceId: invoice.id,
      urls,
    });

    // reopening the link does not push the retry again
    expect(
      ctx.database.tables.invoice.find((row) => row.id === invoice.id)!
        .nextAttemptAt,
    ).toEqual(paused);
  });

  it('does not put an invoice with a charge in progress into a checkout', async () => {
    await subscribeWithCard(ctx);
    ctx.results.push({ status: 'pending', transactionId: 'tx_pending' });

    ctx.advance(31);
    await ctx.subs.runDue();

    await ctx.subs.updatePaymentMethod({ externalId: 'acc_1', urls });

    expect(ctx.hosted.at(-1)).toMatchObject({ mode: 'save', amount: 100 });
  });

  it('charges the prorated difference on upgrade', async () => {
    await subscribeWithCard(ctx);

    // half of the 28-day February period
    ctx.advance(14);
    const result = await ctx.subs.changePlan({
      externalId: 'acc_1',
      planId: 'pro',
      interval: 'month',
    });

    expect(result.type).toBe('changed');
    expect(ctx.charges.at(-1)).toMatchObject({ token: 'tok_1', amount: 1000 });
    expect((await ctx.subs.getEntitlements('acc_1')).planId).toBe('pro');
  });

  it('keeps the old plan when the upgrade charge fails', async () => {
    await subscribeWithCard(ctx);
    ctx.results.push({ status: 'failed', error: 'declined', retryable: true });

    await expect(
      ctx.subs.changePlan({
        externalId: 'acc_1',
        planId: 'pro',
        interval: 'month',
      }),
    ).rejects.toMatchObject({ code: 'PAYMENT_FAILED' });

    expect((await ctx.subs.getEntitlements('acc_1')).planId).toBe('basic');
  });

  it('refuses an upgrade while the renewal of the ended period is pending', async () => {
    await subscribeWithCard(ctx);
    ctx.advance(31); // period over, cron not run yet

    await expect(
      ctx.subs.changePlan({
        externalId: 'acc_1',
        planId: 'pro',
        interval: 'year',
      }),
    ).rejects.toMatchObject({ code: 'BUSY' });
    expect(ctx.charges).toHaveLength(0);

    await ctx.subs.runDue();
    await ctx.subs.changePlan({
      externalId: 'acc_1',
      planId: 'pro',
      interval: 'year',
    });
    expect((await ctx.subs.getEntitlements('acc_1')).planId).toBe('pro');
  });

  it('charges a double-clicked upgrade only once', async () => {
    await subscribeWithCard(ctx);
    ctx.advance(10);

    const change = () =>
      ctx.subs.changePlan({
        externalId: 'acc_1',
        planId: 'pro',
        interval: 'month',
      });
    const results = await Promise.allSettled([change(), change()]);

    expect(results.map((r) => r.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(ctx.charges).toHaveLength(1);
    expect((await ctx.subs.getEntitlements('acc_1')).planId).toBe('pro');

    // nothing left for the cron to charge again
    ctx.advance(1);
    await ctx.subs.runDue();
    expect(ctx.charges).toHaveLength(1);
  });

  it('rejects an upgrade requested while the first one is being charged', async () => {
    await subscribeWithCard(ctx);
    ctx.advance(10);

    // the first charge is slow: the second click reads the claimed row
    let release: () => void = () => undefined;
    const charge = ctx.provider.chargeToken.bind(ctx.provider);
    ctx.provider.chargeToken = (params) =>
      new Promise((resolve) => {
        release = () => resolve(charge(params));
      });

    const change = () =>
      ctx.subs.changePlan({
        externalId: 'acc_1',
        planId: 'pro',
        interval: 'month',
      });

    const first = change();
    await new Promise((resolve) => setTimeout(resolve, 0));

    await expect(change()).rejects.toMatchObject({ code: 'BUSY' });

    release();
    await expect(first).resolves.toMatchObject({ type: 'changed' });
    expect(ctx.charges).toHaveLength(1);
    expect((await ctx.subs.getEntitlements('acc_1')).planId).toBe('pro');
  });

  it('charges an upgrade once when the second click claims after the first is done', async () => {
    const numbers: (() => void)[] = [];
    let hold = false;
    let count = 0;

    ctx = setup({
      invoices: {
        generateNumber: async () => {
          if (hold) await new Promise<void>((resolve) => numbers.push(resolve));

          return `INV-${++count}`;
        },
      },
    });
    await subscribeWithCard(ctx);
    ctx.advance(10);

    // the second change reads the subscription while the first is charged
    const change = () =>
      ctx.subs.changePlan({
        externalId: 'acc_1',
        planId: 'pro',
        interval: 'month',
      });
    const charge = ctx.provider.chargeToken.bind(ctx.provider);
    let second: Promise<unknown> = Promise.resolve();

    ctx.provider.chargeToken = async (params) => {
      if (!hold) {
        hold = true;
        second = change();
        second.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }

      return charge(params);
    };

    await change();
    expect(numbers).toHaveLength(1);
    numbers[0]!();

    await expect(second).rejects.toMatchObject({ code: 'BUSY' });
    expect(ctx.charges).toHaveLength(1);
  });

  it('rejects a second upgrade when the webhook was faster than the answer', async () => {
    await subscribeWithCard(ctx);
    ctx.advance(10);

    const change = () =>
      ctx.subs.changePlan({
        externalId: 'acc_1',
        planId: 'pro',
        interval: 'month',
      });
    const charge = ctx.provider.chargeToken.bind(ctx.provider);

    ctx.provider.chargeToken = async (params) => {
      const result = await charge(params);

      if (ctx.charges.length === 1) {
        await ctx.webhook([
          {
            type: 'payment.succeeded',
            referenceId: params.referenceId,
            transactionId: 'tx_1',
            amount: params.amount,
            currency: params.currency,
          },
        ]);
        await expect(change()).rejects.toMatchObject({ code: 'BUSY' });
      }

      return result;
    };

    await expect(change()).resolves.toMatchObject({ type: 'changed' });
    expect(ctx.charges).toHaveLength(1);
    expect((await ctx.subs.getEntitlements('acc_1')).planId).toBe('pro');

    // applied: the next change is free to go
    ctx.advance(1);
    await expect(
      ctx.subs.changePlan({
        externalId: 'acc_1',
        planId: 'pro',
        interval: 'month',
        quantity: 2,
      }),
    ).resolves.toMatchObject({ type: 'changed' });
  });

  it('applies an upgrade whose answer got lost after the webhook booked it', async () => {
    await subscribeWithCard(ctx);
    ctx.advance(10);

    ctx.provider.chargeToken = async (params) => {
      await ctx.webhook([
        {
          type: 'payment.succeeded',
          referenceId: params.referenceId,
          transactionId: 'tx_up',
          amount: params.amount,
          currency: params.currency,
        },
      ]);
      throw new Error('timeout');
    };
    ctx.events.length = 0;

    await expect(
      ctx.subs.changePlan({
        externalId: 'acc_1',
        planId: 'pro',
        interval: 'month',
      }),
    ).resolves.toMatchObject({
      type: 'changed',
      invoice: { status: 'paid', providerTransactionId: 'tx_up' },
    });
    expect((await ctx.subs.getEntitlements('acc_1')).planId).toBe('pro');
    expect(ctx.events.map((event) => event.type)).toEqual([
      'invoice.paid',
      'subscription.updated',
    ]);
  });

  it('does not charge a new card while the old one is being charged', async () => {
    await subscribeWithCard(ctx);
    const paid = ctx.charges.length;

    ctx.advance(29);

    let release: () => void = () => undefined;
    const charge = ctx.provider.chargeToken.bind(ctx.provider);
    ctx.provider.chargeToken = (params) =>
      new Promise((resolve) => {
        release = () => resolve(charge(params));
      });

    const renewal = ctx.subs.runDue();
    await new Promise((resolve) => setTimeout(resolve, 0));
    ctx.provider.chargeToken = charge;

    await ctx.subs.updatePaymentMethod({ externalId: 'acc_1', urls });
    await ctx.webhook([
      {
        type: 'payment_method.saved',
        referenceId: ctx.hosted.at(-1)!.referenceId,
        token: 'tok_2',
        details: { brand: 'visa', last4: '1111', expiry: '12/31' },
      },
    ]);
    await ctx.subs.runDue();
    release();
    await renewal;

    expect(ctx.charges.slice(paid).map((each) => each.token)).toEqual([
      'tok_1',
    ]);
    expect(ctx.events.map((event) => event.type)).not.toContain(
      'payment.unexpected',
    );
  });

  it('keeps the payment method of the live subscription when a second checkout saves a card', async () => {
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });

    const subscribe = () =>
      ctx.subs.subscribe({
        externalId: 'acc_1',
        planId: 'basic',
        interval: 'month',
        collectionMethod: 'charge_automatically',
        urls,
      });

    await subscribe();
    await subscribe();

    for (const [index, payment] of ctx.hosted.entries()) {
      await ctx.webhook([
        {
          type: 'payment_method.saved',
          referenceId: payment.referenceId,
          token: `tok_${index}`,
          details: { brand: 'visa', last4: '4242', expiry: '12/30' },
        },
        {
          type: 'payment.succeeded',
          referenceId: payment.referenceId,
          transactionId: `tx_${index}`,
          amount: payment.amount,
          currency: payment.currency,
        },
      ]);
    }

    const live = (await ctx.subs.getOverview('acc_1')).subscription!;
    const method = ctx.database.tables.paymentMethod.find(
      (row) => row.id === live.paymentMethodId,
    );

    expect(method).toMatchObject({ token: 'tok_0', status: 'active' });
  });

  it('reports a card payment of an invoice that was booked manually', async () => {
    await subscribeWithCard(ctx);
    ctx.results.push({ status: 'pending', transactionId: 'tx_pending' });

    ctx.advance(31);
    await ctx.subs.runDue();

    const invoice = ctx.database.tables.invoice.find(
      (row) => row.status === 'open',
    )!;

    // booked as a bank transfer, then the pending card charge goes through
    await ctx.subs.markInvoicePaid({ invoiceId: invoice.id });
    await ctx.webhook([
      {
        type: 'payment.succeeded',
        referenceId: `in_${invoice.id}_1`,
        transactionId: 'tx_pending',
        amount: invoice.total,
        currency: invoice.currency,
      },
    ]);

    expect(ctx.events.at(-1)).toMatchObject({
      type: 'payment.unexpected',
      reason: 'already_paid',
      transactionId: 'tx_pending',
      amount: invoice.total,
    });
  });

  it('finishes a checkout when the first webhook delivery failed half-way', async () => {
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'trial',
      interval: 'month',
      collectionMethod: 'charge_automatically',
      urls,
    });
    const payment = ctx.hosted.at(-1)!;
    const date = new Date(ctx.clock.now);

    // first delivery saved the card, then failed before activating
    ctx.database.tables.paymentMethod.push({
      id: 'pm_saved',
      customerId: ctx.database.tables.customer[0]!.id,
      provider: 'fake',
      token: 'tok_1',
      status: 'active',
      brand: 'visa',
      last4: '4242',
      expiry: '12/30',
      createdAt: date,
      updatedAt: date,
    });

    await ctx.webhook([
      {
        type: 'payment_method.saved',
        referenceId: payment.referenceId,
        token: 'tok_1',
        details: { brand: 'visa', last4: '4242', expiry: '12/30' },
      },
    ]);

    const overview = await ctx.subs.getOverview('acc_1');
    expect(overview.subscription?.status).toBe('trialing');
    expect(overview.paymentMethod?.id).toBe('pm_saved');
    expect(ctx.database.tables.paymentMethod).toHaveLength(1);
  });

  it('counts a declined pending charge as one dunning attempt', async () => {
    await subscribeWithCard(ctx);
    ctx.results.push({ status: 'pending', transactionId: 'tx_pending' });

    ctx.advance(31);
    await ctx.subs.runDue();

    // the decline webhook got lost; the status check finds it
    ctx.statuses.push('failed');
    ctx.advance(0.3);
    const summary = await ctx.subs.runDue();

    expect(summary.failed).toBe(1);
    expect(ctx.charges).toHaveLength(1);
    expect((await ctx.subs.getOverview('acc_1')).subscription?.status).toBe(
      'past_due',
    );
    expect(
      ctx.events.filter((e) => e.type === 'invoice.payment_failed'),
    ).toHaveLength(1);

    // next attempt follows the dunning schedule (1 day)
    ctx.advance(1);
    await ctx.subs.runDue();
    expect(ctx.charges).toHaveLength(2);
  });

  it('schedules downgrades and interval switches for the period end', async () => {
    await subscribeWithCard(ctx, 'pro');

    const result = await ctx.subs.changePlan({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'year',
    });

    expect(result.type).toBe('scheduled');
    expect((await ctx.subs.getEntitlements('acc_1')).planId).toBe('pro');

    ctx.advance(29);
    await ctx.subs.runDue();

    const overview = await ctx.subs.getOverview('acc_1');
    expect(overview.subscription).toMatchObject({
      planId: 'basic',
      interval: 'year',
      unitAmount: 10000,
      scheduledPlanId: null,
    });
    expect(ctx.charges.at(-1)?.amount).toBe(10000);
  });

  it('cancels at the period end and can be resumed before', async () => {
    await subscribeWithCard(ctx);

    await ctx.subs.cancel({ externalId: 'acc_1' });
    await ctx.subs.resume({ externalId: 'acc_1' });
    await ctx.subs.cancel({ externalId: 'acc_1' });

    expect((await ctx.subs.getEntitlements('acc_1')).planId).toBe('basic');

    ctx.advance(31);
    const summary = await ctx.subs.runDue();

    expect(summary.canceled).toBe(1);
    expect(ctx.charges).toHaveLength(0);
    expect((await ctx.subs.getEntitlements('acc_1')).planId).toBe('free');
    expect((await ctx.subs.getOverview('acc_1')).subscription).toBeNull();
  });

  it('starts a trial with a saved card and charges at its end', async () => {
    await subscribeWithCard(ctx, 'trial');

    expect(ctx.hosted[0]).toMatchObject({ mode: 'save', amount: 100 });
    expect((await ctx.subs.getOverview('acc_1')).subscription?.status).toBe(
      'trialing',
    );

    ctx.advance(14);
    await ctx.subs.runDue();

    expect(ctx.charges).toEqual([
      expect.objectContaining({ token: 'tok_1', amount: 2000 }),
    ]);
    expect((await ctx.subs.getOverview('acc_1')).subscription?.status).toBe(
      'active',
    );
  });

  it('reminds once before a trial ends', async () => {
    await subscribeWithCard(ctx, 'trial');
    const reminders = () =>
      ctx.events.filter((e) => e.type === 'subscription.trial_will_end');

    ctx.advance(10.5);
    expect((await ctx.subs.runDue()).trialReminders).toBe(0);

    ctx.advance(0.6);
    expect((await ctx.subs.runDue()).trialReminders).toBe(1);
    await ctx.subs.runDue();

    expect(reminders()).toEqual([
      expect.objectContaining({
        amount: 2000,
        subscription: expect.objectContaining({
          planId: 'trial',
          status: 'trialing',
        }),
      }),
    ]);
    expect(ctx.charges).toHaveLength(0);
  });

  it('adds the tax to the reminded amount when prices exclude it', async () => {
    ctx = setup({ tax: { rateBps: 810, inclusive: false } });
    await subscribeWithCard(ctx, 'trial');

    ctx.advance(12);
    await ctx.subs.runDue();

    expect(
      ctx.events.find((e) => e.type === 'subscription.trial_will_end'),
    ).toMatchObject({ amount: 2162 });
  });

  it('does not remind a canceled trial, nor a trial not longer than the lead', async () => {
    await subscribeWithCard(ctx, 'trial');
    await ctx.subs.cancel({ externalId: 'acc_1' });

    ctx.advance(12);
    expect((await ctx.subs.runDue()).trialReminders).toBe(0);

    const short = setup({ trials: { reminderDays: 14 } });
    await subscribeWithCard(short, 'trial');
    short.advance(1);
    expect((await short.subs.runDue()).trialReminders).toBe(0);
    short.advance(1);
    await short.subs.runDue();

    expect(
      short.events.filter((e) => e.type === 'subscription.trial_will_end'),
    ).toHaveLength(0);
    expect(short.database.tables.subscription[0]?.trialReminderAt).not.toBe(
      null,
    );
  });

  it('reminds a trial that was canceled and resumed', async () => {
    await subscribeWithCard(ctx, 'trial');
    await ctx.subs.cancel({ externalId: 'acc_1' });
    await ctx.subs.resume({ externalId: 'acc_1' });

    ctx.advance(12);
    expect((await ctx.subs.runDue()).trialReminders).toBe(1);
  });

  it('reminds again with the new amount after a plan change in the trial', async () => {
    await subscribeWithCard(ctx, 'trial');

    ctx.advance(12);
    await ctx.subs.runDue();
    await ctx.subs.changePlan({
      externalId: 'acc_1',
      planId: 'pro',
      interval: 'month',
    });
    await ctx.subs.runDue();

    expect(
      ctx.events
        .filter((e) => e.type === 'subscription.trial_will_end')
        .map((e) => ('amount' in e ? e.amount : null)),
    ).toEqual([2000, 3000]);
  });

  it('reminds once when two runs overlap', async () => {
    await subscribeWithCard(ctx, 'trial');

    ctx.advance(12);
    const runs = await Promise.all([ctx.subs.runDue(), ctx.subs.runDue()]);

    expect(runs.map((run) => run.trialReminders).sort()).toEqual([0, 1]);
    expect(
      ctx.events.filter((e) => e.type === 'subscription.trial_will_end'),
    ).toHaveLength(1);
  });

  it('offers the trial only before the first subscription', async () => {
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    expect((await ctx.subs.getOverview('acc_1')).trialEligible).toBe(true);

    await subscribeWithCard(ctx, 'trial');
    await ctx.subs.cancel({ externalId: 'acc_1', immediately: true });

    const overview = await ctx.subs.getOverview('acc_1');
    expect(overview.subscription).toBe(null);
    expect(overview.trialEligible).toBe(false);
  });

  it('sends no trial reminders with reminderDays 0', async () => {
    ctx = setup({ trials: { reminderDays: 0 } });
    await subscribeWithCard(ctx, 'trial');

    ctx.advance(13.9);
    expect((await ctx.subs.runDue()).trialReminders).toBe(0);
  });

  it('expires a checkout whose payment failed', async () => {
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'charge_automatically',
      urls,
    });
    const payment = ctx.hosted.at(-1)!;

    await ctx.webhook([
      {
        type: 'payment.failed',
        referenceId: payment.referenceId,
        transactionId: 'tx_declined',
        error: 'declined',
      },
    ]);

    // its first invoice belongs to the checkout, not to "pay online"
    await expect(
      ctx.subs.payInvoice({
        externalId: 'acc_1',
        invoiceId: ctx.database.tables.invoice[0]!.id,
        urls,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });

    ctx.advance(2);
    await ctx.subs.runDue();

    expect(ctx.database.tables.subscription[0]?.status).toBe(
      'incomplete_expired',
    );
    expect(ctx.database.tables.invoice[0]?.status).toBe('void');
  });

  it('never activates a checkout that is paid after the customer was closed', async () => {
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'charge_automatically',
      urls,
    });
    const payment = ctx.hosted.at(-1)!;

    // account deleted while the checkout is open
    await expect(
      ctx.subs.cancel({ externalId: 'acc_1', immediately: true }),
    ).rejects.toMatchObject({ code: 'NO_SUBSCRIPTION' });

    // its void invoice cannot be marked paid
    await expect(
      ctx.subs.markInvoicePaid({
        invoiceId: ctx.database.tables.invoice[0]!.id,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(ctx.database.tables.invoice[0]?.status).toBe('void');

    await ctx.webhook([
      {
        type: 'payment_method.saved',
        referenceId: payment.referenceId,
        token: 'tok_1',
        details: { brand: 'visa', last4: '4242', expiry: '12/30' },
      },
      {
        type: 'payment.succeeded',
        referenceId: payment.referenceId,
        transactionId: 'tx_late',
        amount: payment.amount,
        currency: payment.currency,
      },
    ]);

    expect(ctx.database.tables.subscription[0]?.status).toBe('canceled');
    expect(ctx.database.tables.invoice[0]?.status).toBe('void');
    expect((await ctx.subs.getEntitlements('acc_1')).planId).toBe('free');

    ctx.advance(40);
    await ctx.subs.runDue();
    expect(ctx.charges).toHaveLength(0);
  });

  it('refuses to mark the first invoice of an open checkout as paid', async () => {
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'charge_automatically',
      urls,
    });

    await expect(
      ctx.subs.markInvoicePaid({
        invoiceId: ctx.database.tables.invoice[0]!.id,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('moves open card invoices to the QR-bill when switching to invoice', async () => {
    await subscribeWithCard(ctx);
    ctx.results.push({ status: 'failed', error: 'declined', retryable: true });

    ctx.advance(31);
    await ctx.subs.runDue();
    expect((await ctx.subs.getOverview('acc_1')).subscription?.status).toBe(
      'past_due',
    );

    await ctx.subs.switchToInvoice({ externalId: 'acc_1' });

    const renewal = ctx.database.tables.invoice.find(
      (invoice) => invoice.status === 'open',
    );
    expect(renewal).toMatchObject({
      collectionMethod: 'send_invoice',
      attemptCount: 0,
    });

    // no more card retries; invoice dunning takes over
    ctx.advance(5);
    await ctx.subs.runDue();
    expect(ctx.charges).toHaveLength(1);
    expect(ctx.events.some((e) => e.type === 'invoice.overdue')).toBe(true);
  });

  it('ignores a late card update of an ended subscription', async () => {
    await subscribeWithCard(ctx);
    // card update started, then the subscription ends and a new one starts
    await ctx.subs.updatePaymentMethod({ externalId: 'acc_1', urls });
    const lateUpdate = ctx.hosted.at(-1)!;

    await ctx.subs.cancel({ externalId: 'acc_1', immediately: true });
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'pro',
      interval: 'month',
      collectionMethod: 'charge_automatically',
      urls,
    });
    const fresh = ctx.hosted.at(-1)!;
    await ctx.webhook([
      {
        type: 'payment_method.saved',
        referenceId: fresh.referenceId,
        token: 'tok_new',
        details: { brand: 'visa', last4: '1111', expiry: '01/31' },
      },
      {
        type: 'payment.succeeded',
        referenceId: fresh.referenceId,
        transactionId: 'tx_new',
        amount: fresh.amount,
        currency: fresh.currency,
      },
    ]);

    // the old zahls tab is finished afterwards
    await ctx.webhook([
      {
        type: 'payment_method.saved',
        referenceId: lateUpdate.referenceId,
        token: 'tok_late',
        details: { brand: 'visa', last4: '2222', expiry: '02/32' },
      },
    ]);

    const overview = await ctx.subs.getOverview('acc_1');
    expect(overview.paymentMethod?.token).toBe('tok_new');
    expect(overview.subscription?.paymentMethodId).toBe(
      overview.paymentMethod?.id,
    );
  });

  it('renews at the price the subscription was bought at', async () => {
    await subscribeWithCard(ctx);

    // the price list changes afterwards
    const repriced = createSubscriptions({
      database: ctx.database,
      provider: ctx.provider,
      plans: plans.map((plan) =>
        plan.id === 'basic'
          ? { ...plan, prices: { month: { amount: 1500, currency: 'CHF' } } }
          : plan,
      ),
      defaultPlanId: 'free',
      tax: { rateBps: 810 },
      now: () => new Date(ctx.clock.now),
    });

    ctx.advance(31);
    await repriced.runDue();

    expect(ctx.charges).toEqual([
      expect.objectContaining({ token: 'tok_1', amount: 1000 }),
    ]);
  });

  it('withdraws a scheduled change while an invoice is overdue', async () => {
    await subscribeWithCard(ctx, 'pro');
    const subscription = ctx.database.tables.subscription[0]!;
    subscription.status = 'past_due';
    subscription.scheduledPlanId = 'basic';
    subscription.scheduledInterval = 'month';

    const result = await ctx.subs.changePlan({
      externalId: 'acc_1',
      planId: 'pro',
      interval: 'month',
    });

    expect(result.type).toBe('unchanged');
    expect(ctx.database.tables.subscription[0]?.scheduledPlanId).toBeNull();
  });

  it('does not go back to the card when a running charge fails after switching to invoice', async () => {
    await subscribeWithCard(ctx);
    ctx.results.push({ status: 'pending', transactionId: 'tx_pending' });

    ctx.advance(31);
    await ctx.subs.runDue();
    await ctx.subs.switchToInvoice({ externalId: 'acc_1' });

    // the running charge is declined
    ctx.statuses.push('failed');
    ctx.advance(0.3);
    await ctx.subs.runDue();

    ctx.advance(2);
    await ctx.subs.runDue();

    expect(ctx.charges).toHaveLength(1);
    expect(
      ctx.database.tables.invoice.find((invoice) => invoice.status === 'open'),
    ).toMatchObject({ collectionMethod: 'send_invoice' });
  });

  it('turns a failed last card retry into a QR invoice after switching to invoice', async () => {
    await subscribeWithCard(ctx);
    ctx.results.push(
      { status: 'failed', error: 'declined', retryable: true },
      { status: 'failed', error: 'declined', retryable: true },
      { status: 'failed', error: 'declined', retryable: true },
      { status: 'pending', transactionId: 'tx_last' },
    );

    ctx.advance(31);
    await ctx.subs.runDue();
    for (const days of [1, 3, 5]) {
      ctx.advance(days);
      await ctx.subs.runDue();
    }

    // the last retry is still running when the customer switches
    await ctx.subs.switchToInvoice({ externalId: 'acc_1' });
    ctx.statuses.push('failed');
    ctx.advance(0.3);
    await ctx.subs.runDue();

    const open = ctx.database.tables.invoice.find(
      (invoice) => invoice.status === 'open',
    );
    expect(open).toMatchObject({ collectionMethod: 'send_invoice' });
    expect(ctx.charges).toHaveLength(4);

    // invoice dunning: a reminder now, the plan locks only after the grace
    ctx.advance(0.1);
    await ctx.subs.runDue();
    expect(ctx.events.some((e) => e.type === 'invoice.overdue')).toBe(true);
    expect((await ctx.subs.getOverview('acc_1')).subscription?.status).toBe(
      'past_due',
    );
  });

  it('sends the invoice when a not yet charged card invoice moves to invoice', async () => {
    await subscribeWithCard(ctx);
    ctx.results.push({ status: 'error', error: 'HTTP 503' });

    ctx.advance(31);
    await ctx.subs.runDue(); // postponed, no attempt counted

    await ctx.subs.switchToInvoice({ externalId: 'acc_1' });

    const created = ctx.events.filter((e) => e.type === 'invoice.created');
    expect(created.at(-1)).toMatchObject({
      invoice: { collectionMethod: 'send_invoice' },
    });
  });

  it('expires abandoned checkouts', async () => {
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'charge_automatically',
      urls,
    });

    ctx.advance(2);
    const summary = await ctx.subs.runDue();

    expect(summary.expiredCheckouts).toBe(1);
    expect(ctx.database.tables.subscription[0]?.status).toBe(
      'incomplete_expired',
    );
    expect(ctx.database.tables.invoice[0]?.status).toBe('void');
  });
});

describe('invoice subscriptions', () => {
  it('activates immediately and escalates overdue invoices', async () => {
    const ctx = setup();
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });

    const result = await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'year',
      collectionMethod: 'send_invoice',
      urls,
    });

    expect(result.type).toBe('subscribed');
    if (result.type !== 'subscribed') return;

    expect(result.invoice).toMatchObject({ status: 'open', total: 10000 });
    // payable until the end of 02.03.2026 in Zurich (30 days)
    expect(result.invoice!.dueAt.toISOString()).toBe(
      '2026-03-02T22:59:59.999Z',
    );
    expect(await ctx.subs.hasFeature('acc_1', 'newsletter')).toBe(true);

    // on the due date the invoice is not overdue yet
    ctx.advance(30);
    await ctx.subs.runDue();
    expect((await ctx.subs.getOverview('acc_1')).subscription?.status).toBe(
      'active',
    );

    ctx.advance(1);
    await ctx.subs.runDue();
    expect((await ctx.subs.getOverview('acc_1')).subscription?.status).toBe(
      'past_due',
    );

    // grace until the end of 16.03.
    ctx.advance(13);
    await ctx.subs.runDue();
    expect((await ctx.subs.getOverview('acc_1')).subscription?.status).toBe(
      'past_due',
    );

    ctx.advance(1);
    await ctx.subs.runDue();
    expect((await ctx.subs.getOverview('acc_1')).subscription?.status).toBe(
      'unpaid',
    );
    expect(
      ctx.events
        .filter((e) => e.type === 'invoice.overdue')
        .map((e) => 'final' in e && e.final),
    ).toEqual([false, true]);

    // bank transfer arrives, booked manually
    await ctx.subs.markInvoicePaid({ invoiceId: result.invoice!.id });
    expect((await ctx.subs.getOverview('acc_1')).subscription?.status).toBe(
      'active',
    );
    expect(ctx.charges).toHaveLength(0);
  });

  it.each([
    ['uuid ids', undefined],
    ['ids containing "_"', () => `inv_${Math.random().toString(36).slice(2)}`],
  ])(
    'offers an online payment link for an open invoice (%s)',
    async (_, generateId) => {
      const ctx = setup(generateId ? { generateId } : {});
      await ctx.subs.upsertCustomer({
        externalId: 'acc_1',
        email: 'a@b.ch',
        name: 'A',
      });
      const result = await ctx.subs.subscribe({
        externalId: 'acc_1',
        planId: 'basic',
        interval: 'month',
        collectionMethod: 'send_invoice',
        urls,
      });
      if (result.type !== 'subscribed') throw new Error('expected subscribed');

      const { url } = await ctx.subs.payInvoice({
        externalId: 'acc_1',
        invoiceId: result.invoice!.id,
        urls,
      });
      const payment = ctx.hosted.at(-1)!;

      expect(url).toBe('https://pay/1');
      expect(payment.mode).toBe('charge');

      await ctx.webhook([
        {
          type: 'payment.succeeded',
          referenceId: payment.referenceId,
          transactionId: 'tx_link',
          amount: 1000,
          currency: 'CHF',
        },
      ]);

      expect((await ctx.subs.listInvoices('acc_1'))[0]?.status).toBe('paid');
    },
  );

  it('invoices the prorated upgrade instead of charging', async () => {
    const ctx = setup();
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
    });

    ctx.advance(14);
    const result = await ctx.subs.changePlan({
      externalId: 'acc_1',
      planId: 'pro',
      interval: 'month',
    });

    expect(result.type === 'changed' && result.invoice?.total).toBe(1000);
    expect(result.type === 'changed' && result.invoice?.status).toBe('open');
    expect(ctx.charges).toHaveLength(0);
  });

  it('switches from invoice to card through updatePaymentMethod', async () => {
    const ctx = setup();
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
    });

    await ctx.subs.updatePaymentMethod({ externalId: 'acc_1', urls });
    const payment = ctx.hosted.at(-1)!;
    expect(payment).toMatchObject({ mode: 'save', amount: 100 });

    await ctx.webhook([
      {
        type: 'payment_method.saved',
        referenceId: payment.referenceId,
        token: 'tok_9',
        details: { brand: 'twint', last4: null, expiry: null },
      },
    ]);

    expect(
      (await ctx.subs.getOverview('acc_1')).subscription?.collectionMethod,
    ).toBe('charge_automatically');

    // the open QR invoice is charged to the card on its due date instead of
    // running into invoice dunning
    const [invoice] = ctx.database.tables.invoice;
    expect(invoice).toMatchObject({
      collectionMethod: 'charge_automatically',
      status: 'open',
    });

    ctx.advance(31);
    await ctx.subs.runDue();

    // the QR invoice (and the renewal after it) went to the card
    expect(ctx.charges.length).toBeGreaterThan(0);
    expect(ctx.charges.every((charge) => charge.token === 'tok_9')).toBe(true);
    expect(ctx.database.tables.invoice[0]?.status).toBe('paid');
    expect(ctx.events.some((e) => e.type === 'invoice.overdue')).toBe(false);
  });
});

describe('races and settlement', () => {
  async function subscribeByInvoice(
    ctx: ReturnType<typeof setup>,
    externalId: string,
    planId = 'basic',
  ) {
    await ctx.subs.upsertCustomer({
      externalId,
      email: `${externalId}@b.ch`,
      name: externalId,
    });
    const result = await ctx.subs.subscribe({
      externalId,
      planId,
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
    });
    if (result.type !== 'subscribed') throw new Error('expected subscribed');

    return result;
  }

  /** Runs `change` while `runDue` is renewing acc_1 (its email is sent). */
  function duringRenewalOfFirst(
    ctx: ReturnType<typeof setup>,
    change: () => Promise<unknown>,
  ) {
    let done = false;

    return (event: SubscriptionEvent) =>
      event.type === 'subscription.renewed' &&
      event.customer.externalId === 'acc_1' &&
      !done
        ? ((done = true), change())
        : undefined;
  }

  it.each([
    [
      'a plan change in the trial',
      'trial',
      (ctx: ReturnType<typeof setup>) =>
        ctx.subs.changePlan({
          externalId: 'acc_2',
          planId: 'pro',
          interval: 'month',
        }),
      { planId: 'pro', status: 'active' },
    ],
    [
      'a withdrawn cancellation',
      'basic',
      (ctx: ReturnType<typeof setup>) =>
        ctx.subs.resume({ externalId: 'acc_2' }),
      { planId: 'basic', status: 'active' },
    ],
    [
      'a withdrawn downgrade',
      'pro',
      (ctx: ReturnType<typeof setup>) =>
        ctx.subs.changePlan({
          externalId: 'acc_2',
          planId: 'pro',
          interval: 'month',
        }),
      { planId: 'pro', status: 'active' },
    ],
  ])(
    'keeps %s made while the cron renews another subscription',
    async (_, planId, change, expected) => {
      const hook: { onEvent?: (event: SubscriptionEvent) => unknown } = {};
      const ctx = setup({
        onEvent: async (event) => {
          await hook.onEvent?.(event);
        },
      });

      for (const externalId of ['acc_1', 'acc_2']) {
        const { invoice } = await subscribeByInvoice(ctx, externalId, planId);
        if (invoice) await ctx.subs.markInvoicePaid({ invoiceId: invoice.id });
        ctx.advance(0.01);
      }

      if (planId === 'basic') await ctx.subs.cancel({ externalId: 'acc_2' });
      if (planId === 'pro') {
        await ctx.subs.changePlan({
          externalId: 'acc_2',
          planId: 'basic',
          interval: 'month',
        });
      }

      ctx.advance(31);
      hook.onEvent = duringRenewalOfFirst(ctx, () => change(ctx));
      await ctx.subs.runDue();
      // the next run renews acc_2 with the change
      await ctx.subs.runDue();

      const subscription = (await ctx.subs.getOverview('acc_2')).subscription;
      expect(subscription).toMatchObject(expected);
      expect(subscription?.currentPeriodEnd.getTime()).toBeGreaterThan(
        ctx.clock.now.getTime(),
      );
      const renewal = ctx.database.tables.invoice.find(
        (invoice) =>
          invoice.subscriptionId === subscription?.id &&
          invoice.reason === 'subscription_cycle',
      );
      expect(renewal?.lines[0]?.planId).toBe(expected.planId);
    },
  );

  it('does not give a free period for a late payment after the lock', async () => {
    const ctx = setup();
    ctx.clock.now = new Date('2026-03-01T10:00:00.000Z');
    const { invoice } = await subscribeByInvoice(ctx, 'acc_1');

    // period 01.03.–01.04., due 31.03.: overdue in the night to 01.04.
    // (before the period ends), locked after the grace (14.04.)
    ctx.clock.now = new Date('2026-04-01T06:00:00.000Z');
    await ctx.subs.runDue();
    ctx.advance(14);
    await ctx.subs.runDue();
    expect((await ctx.subs.getOverview('acc_1')).subscription?.status).toBe(
      'unpaid',
    );
    expect(ctx.database.tables.invoice).toHaveLength(1);

    // paid on 20.04.: the March invoice was used up (01.03.–14.04.), so the
    // next period starts now and is invoiced
    ctx.advance(5);
    await ctx.subs.markInvoicePaid({ invoiceId: invoice!.id });
    await ctx.subs.runDue();

    const overview = await ctx.subs.getOverview('acc_1');
    expect(overview.subscription?.status).toBe('active');
    expect(overview.invoices).toHaveLength(2);
    expect(overview.invoices[0]).toMatchObject({
      status: 'open',
      reason: 'subscription_cycle',
      periodStart: ctx.clock.now,
    });
  });

  it('unlocks the rest of the paid period after a late card payment', async () => {
    const ctx = setup();
    await subscribeWithCard(ctx);
    ctx.results.push(
      ...Array.from({ length: 4 }, () => ({
        status: 'failed' as const,
        error: 'declined',
        retryable: true,
      })),
    );

    // renewal on 03.03. (period 28.02.–31.03.), locked after 1 + 3 + 5 days
    ctx.advance(31);
    await ctx.subs.runDue();
    const { currentPeriodStart, currentPeriodEnd } =
      ctx.database.tables.subscription[0]!;
    for (const days of [1, 3, 5]) {
      ctx.advance(days);
      await ctx.subs.runDue();
    }

    ctx.advance(2);
    const open = ctx.database.tables.invoice.find((i) => i.status === 'open')!;
    await ctx.subs.markInvoicePaid({ invoiceId: open.id });

    const subscription = ctx.database.tables.subscription[0]!;
    const usedBeforeLock =
      open.dueAt.getTime() +
      9 * 24 * 60 * 60 * 1000 -
      currentPeriodStart.getTime();
    expect(subscription.status).toBe('active');
    expect(subscription.currentPeriodEnd.getTime()).toBe(
      ctx.clock.now.getTime() +
        currentPeriodEnd.getTime() -
        currentPeriodStart.getTime() -
        usedBeforeLock,
    );
  });

  it('marks a subscription ended by dunning as unpaid', async () => {
    const ctx = setup({ dunning: { finalAction: 'cancel' } });
    await subscribeByInvoice(ctx, 'acc_1');

    ctx.advance(31);
    await ctx.subs.runDue();
    ctx.advance(14);
    await ctx.subs.runDue();

    expect(ctx.database.tables.invoice[0]?.status).toBe('uncollectible');
    expect(
      ctx.events.find((e) => e.type === 'subscription.canceled'),
    ).toMatchObject({ reason: 'unpaid' });
  });

  it.each([['oldest first'], ['newest first']])(
    'unlocks the rest of the locked period whichever invoice is paid last (%s)',
    async (order) => {
      const ctx = setup();
      ctx.clock.now = new Date('2026-04-01T08:00:00.000Z');
      await subscribeByInvoice(ctx, 'acc_1');

      // April has 30 days: renewed on 01.05. before the first invoice is
      // overdue, locked on 16.05., the May invoice overdue as well
      for (const at of [
        '2026-05-01T12:00:00.000Z',
        '2026-05-02T06:00:00.000Z',
        '2026-05-16T06:00:00.000Z',
        '2026-06-02T06:00:00.000Z',
      ]) {
        ctx.clock.now = new Date(at);
        await ctx.subs.runDue();
      }

      const locked = structuredClone(ctx.database.tables.subscription[0]!);
      expect(locked.status).toBe('unpaid');
      expect(locked.lockedAt?.toISOString()).toBe('2026-05-16T06:00:00.000Z');

      ctx.clock.now = new Date('2026-06-20T06:00:00.000Z');
      const invoices = ctx.database.tables.invoice.filter(
        (invoice) => invoice.status === 'open',
      );
      expect(invoices).toHaveLength(2);
      if (order === 'newest first') invoices.reverse();
      for (const invoice of invoices) {
        await ctx.subs.markInvoicePaid({ invoiceId: invoice.id });
      }

      const subscription = ctx.database.tables.subscription[0]!;
      expect(subscription).toMatchObject({ status: 'active', lockedAt: null });
      // the May period had 01.06. − 16.05. left when it was locked
      expect(subscription.currentPeriodEnd.getTime()).toBe(
        ctx.clock.now.getTime() +
          locked.currentPeriodEnd.getTime() -
          locked.lockedAt!.getTime(),
      );
    },
  );

  it('stays locked until every overdue invoice is paid after switching to the card', async () => {
    const ctx = setup();
    ctx.clock.now = new Date('2026-04-01T08:00:00.000Z');
    await subscribeByInvoice(ctx, 'acc_1');
    for (const at of [
      '2026-05-01T12:00:00.000Z',
      '2026-05-02T06:00:00.000Z',
      '2026-05-16T06:00:00.000Z',
      '2026-06-02T06:00:00.000Z',
    ]) {
      ctx.clock.now = new Date(at);
      await ctx.subs.runDue();
    }
    expect(ctx.database.tables.subscription[0]?.status).toBe('unpaid');

    // a card is saved and pays the April invoice; May is still overdue
    ctx.clock.now = new Date('2026-06-05T06:00:00.000Z');
    await ctx.subs.updatePaymentMethod({ externalId: 'acc_1', urls });
    const payment = ctx.hosted.at(-1)!;
    await ctx.webhook([
      {
        type: 'payment_method.saved',
        referenceId: payment.referenceId,
        token: 'tok_2',
        details: { brand: 'visa', last4: '4242', expiry: '12/30' },
      },
      {
        type: 'payment.succeeded',
        referenceId: payment.referenceId,
        transactionId: 'tx_april',
        amount: payment.amount,
        currency: payment.currency,
      },
    ]);
    expect(ctx.database.tables.subscription[0]?.status).toBe('unpaid');

    // the May invoice goes to the card right away – then it is unlocked
    await ctx.subs.runDue();
    expect(ctx.charges).toHaveLength(1);
    expect(ctx.database.tables.subscription[0]?.status).toBe('active');
    expect(
      ctx.database.tables.invoice.every((invoice) => invoice.status === 'paid'),
    ).toBe(true);
  });

  it('counts the lock, not a later switch to invoice, after a late payment', async () => {
    const ctx = setup();
    await subscribeWithCard(ctx);
    ctx.results.push(
      ...Array.from({ length: 4 }, () => ({
        status: 'failed' as const,
        error: 'declined',
        retryable: true,
      })),
    );

    ctx.advance(31);
    await ctx.subs.runDue();
    for (const days of [1, 3, 5]) {
      ctx.advance(days);
      await ctx.subs.runDue();
    }
    const locked = structuredClone(ctx.database.tables.subscription[0]!);
    expect(locked.status).toBe('unpaid');

    // the declined card is replaced by the QR-bill, paid the next day
    ctx.advance(3);
    await ctx.subs.switchToInvoice({ externalId: 'acc_1' });
    ctx.advance(1);
    const open = ctx.database.tables.invoice.find((i) => i.status === 'open')!;
    await ctx.subs.markInvoicePaid({ invoiceId: open.id });

    expect(
      ctx.database.tables.subscription[0]?.currentPeriodEnd.getTime(),
    ).toBe(
      ctx.clock.now.getTime() +
        locked.currentPeriodEnd.getTime() -
        locked.lockedAt!.getTime(),
    );
  });

  it('lifts past_due when the overdue invoice is voided', async () => {
    const ctx = setup();
    await subscribeWithCard(ctx);
    ctx.results.push({ status: 'failed', error: 'declined', retryable: true });

    ctx.advance(31);
    await ctx.subs.runDue();
    const open = ctx.database.tables.invoice.find((i) => i.status === 'open')!;
    expect(ctx.database.tables.subscription[0]?.status).toBe('past_due');

    await ctx.subs.voidInvoice({ invoiceId: open.id });
    expect(ctx.database.tables.subscription[0]?.status).toBe('active');

    // and it renews (and is charged) again
    ctx.advance(31);
    await ctx.subs.runDue();
    expect(ctx.charges).toHaveLength(2);
    expect(ctx.database.tables.invoice.at(-1)?.status).toBe('paid');
  });

  it('continues with invoice dunning when a running charge is declined after switching to invoice', async () => {
    const ctx = setup();
    await subscribeWithCard(ctx);
    const chargeToken = ctx.provider.chargeToken.bind(ctx.provider);
    ctx.provider.chargeToken = async (params) => {
      await ctx.subs.switchToInvoice({ externalId: 'acc_1' });
      await chargeToken(params);
      return { status: 'pending', transactionId: 'tx_p' };
    };

    ctx.advance(31);
    await ctx.subs.runDue();
    const open = ctx.database.tables.invoice.find((i) => i.status === 'open')!;

    await ctx.webhook([
      {
        type: 'payment.failed',
        referenceId: `in_${open.id}_1`,
        transactionId: 'tx_p',
        error: 'declined',
      },
    ]);

    expect(ctx.database.tables.subscription[0]?.status).toBe('active');
    expect(
      ctx.database.tables.invoice.find((i) => i.id === open.id),
    ).toMatchObject({
      collectionMethod: 'send_invoice',
      attemptCount: 0,
    });

    ctx.advance(0.01);
    await ctx.subs.runDue();
    expect(ctx.database.tables.subscription[0]?.status).toBe('past_due');
    expect(
      ctx.events
        .filter((e) => e.type === 'invoice.overdue')
        .map((e) => 'final' in e && e.final),
    ).toEqual([false]);
  });

  it('does not lock the plan after an outage during a switch to invoice', async () => {
    const ctx = setup();
    await subscribeWithCard(ctx);
    ctx.results.push({ status: 'failed', error: 'declined', retryable: true });

    ctx.advance(31);
    await ctx.subs.runDue();
    expect(ctx.database.tables.subscription[0]?.status).toBe('past_due');

    // the day-1 retry runs into an outage while the customer switches
    const chargeToken = ctx.provider.chargeToken.bind(ctx.provider);
    ctx.provider.chargeToken = async (params) => {
      await ctx.subs.switchToInvoice({ externalId: 'acc_1' });
      await chargeToken(params);
      return { status: 'error', error: 'HTTP 503' };
    };
    ctx.advance(1);
    await ctx.subs.runDue();

    // unanswered charge: the next step waits for its webhook (6 hours)
    ctx.advance(6 / 24);
    await ctx.subs.runDue();

    expect(ctx.database.tables.subscription[0]?.status).toBe('past_due');
    expect(
      ctx.events
        .filter((e) => e.type === 'invoice.overdue')
        .map((e) => 'final' in e && e.final),
    ).toEqual([false]);
  });
});

describe('subscribing again with an overdue invoice', () => {
  async function subscribe(
    ctx: ReturnType<typeof setup>,
    collectionMethod: 'send_invoice' | 'charge_automatically' = 'send_invoice',
  ) {
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });

    return ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod,
      urls,
    });
  }

  async function payOnline(ctx: ReturnType<typeof setup>, invoiceId: string) {
    await ctx.subs.payInvoice({ externalId: 'acc_1', invoiceId, urls });
    const payment = ctx.hosted.at(-1)!;

    await ctx.webhook([
      {
        type: 'payment.succeeded',
        referenceId: payment.referenceId,
        transactionId: 'tx_late',
        amount: payment.amount,
        currency: payment.currency,
      },
    ]);
  }

  it('refuses a new subscription after canceling an unpaid one by invoice', async () => {
    const ctx = setup();
    const first = await subscribe(ctx);
    if (first.type !== 'subscribed') throw new Error('expected subscribed');

    // overdue, then locked after the grace days
    ctx.advance(31);
    await ctx.subs.runDue();
    ctx.advance(14);
    await ctx.subs.runDue();
    expect(ctx.database.tables.subscription[0]?.status).toBe('unpaid');

    // canceling an unpaid subscription ends it at once and stops dunning –
    // the invoice of the served period stays open and owed
    await ctx.subs.cancel({ externalId: 'acc_1' });
    expect(ctx.database.tables.subscription[0]?.status).toBe('canceled');
    expect(ctx.database.tables.invoice[0]).toMatchObject({
      id: first.invoice!.id,
      status: 'open',
      nextAttemptAt: null,
    });

    for (const collectionMethod of [
      'send_invoice',
      'charge_automatically',
    ] as const) {
      await expect(subscribe(ctx, collectionMethod)).rejects.toMatchObject({
        code: 'OVERDUE_INVOICE',
      });
    }
    expect(ctx.database.tables.subscription).toHaveLength(1);
    expect(await ctx.subs.hasFeature('acc_1', 'newsletter')).toBe(false);

    // the customer can still pay it online, then subscribe again
    await payOnline(ctx, first.invoice!.id);
    expect(ctx.database.tables.invoice[0]?.status).toBe('paid');

    expect((await subscribe(ctx)).type).toBe('subscribed');
  });

  it('refuses a new subscription once the invoice of an ended one is past due', async () => {
    const ctx = setup();
    await subscribe(ctx);

    // ended after a day, before its invoice was due: owed, but not overdue
    // yet, so not blocking
    ctx.advance(1);
    await ctx.subs.cancel({ externalId: 'acc_1', immediately: true });
    expect(ctx.database.tables.invoice[0]?.status).toBe('open');
    ctx.advance(28);
    await ctx.subs.runDue();

    const second = await subscribe(ctx);
    if (second.type !== 'subscribed') throw new Error('expected subscribed');
    await ctx.subs.cancel({ externalId: 'acc_1', immediately: true });
    await ctx.subs.voidInvoice({ invoiceId: second.invoice!.id });

    // the first invoice is past its due date now, without any dunning step
    ctx.advance(2);
    await ctx.subs.runDue();
    expect(ctx.events.some((e) => e.type === 'invoice.overdue')).toBe(false);

    await expect(subscribe(ctx)).rejects.toMatchObject({
      code: 'OVERDUE_INVOICE',
    });

    // booked manually (bank transfer) → free to subscribe again
    await ctx.subs.markInvoicePaid({
      invoiceId: ctx.database.tables.invoice[0]!.id,
    });
    expect((await subscribe(ctx)).type).toBe('subscribed');
  });

  it('refuses a new subscription after canceling an unpaid card subscription', async () => {
    const ctx = setup();
    await subscribeWithCard(ctx);
    ctx.results.push(
      ...Array.from({ length: 4 }, () => ({
        status: 'failed' as const,
        error: 'insufficient funds',
        retryable: true,
      })),
    );

    ctx.advance(31);
    await ctx.subs.runDue();
    for (const days of [1, 3, 5]) {
      ctx.advance(days);
      await ctx.subs.runDue();
    }
    expect(ctx.database.tables.subscription[0]?.status).toBe('unpaid');

    await ctx.subs.cancel({ externalId: 'acc_1' });

    for (const collectionMethod of [
      'send_invoice',
      'charge_automatically',
    ] as const) {
      await expect(subscribe(ctx, collectionMethod)).rejects.toMatchObject({
        code: 'OVERDUE_INVOICE',
      });
    }
  });

  it('refuses a new subscription while an invoice is written off', async () => {
    const ctx = setup({ dunning: { finalAction: 'cancel' } });
    await subscribe(ctx);

    ctx.advance(31);
    await ctx.subs.runDue();
    ctx.advance(14);
    await ctx.subs.runDue();

    const [invoice] = ctx.database.tables.invoice;
    expect(invoice?.status).toBe('uncollectible');
    expect(ctx.database.tables.subscription[0]?.status).toBe('canceled');

    await expect(subscribe(ctx)).rejects.toMatchObject({
      code: 'OVERDUE_INVOICE',
    });

    // still payable online
    await payOnline(ctx, invoice!.id);
    expect(ctx.database.tables.invoice[0]?.status).toBe('paid');

    expect((await subscribe(ctx)).type).toBe('subscribed');
  });

  it('does not count a card charge that is still running as overdue', async () => {
    const ctx = setup();
    await subscribeWithCard(ctx);
    ctx.results.push({ status: 'pending', transactionId: 'tx_pending' });

    ctx.advance(31);
    await ctx.subs.runDue();
    await ctx.subs.cancel({ externalId: 'acc_1', immediately: true });

    expect(ctx.database.tables.invoice.at(-1)).toMatchObject({
      status: 'open',
      providerTransactionId: 'tx_pending',
    });
    expect((await subscribe(ctx, 'charge_automatically')).type).toBe(
      'redirect',
    );
  });
});

describe('coupons', () => {
  const coupons: Coupon[] = [
    {
      id: 'welcome',
      name: 'Welcome',
      percentOff: 50,
      duration: { periods: 3 },
      intervals: ['month'],
      firstSubscriptionOnly: true,
    },
    { id: 'free-month', name: 'Free month', percentOff: 100, duration: 'once' },
    {
      id: 'partner',
      name: 'Partner',
      amountOff: { amount: 300, currency: 'CHF' },
      duration: 'forever',
      planIds: ['basic'],
    },
  ];

  let ctx: ReturnType<typeof setup>;

  beforeEach(async () => {
    ctx = setup({ coupons });
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'Kasse@Verein.ch',
      name: 'FC Test',
    });
  });

  /** Subscribes by card with a code and completes the hosted checkout. */
  async function subscribeCard(
    params: {
      planId?: string;
      interval?: 'month' | 'year';
      promotionCode?: string;
      couponId?: string;
    } = {},
  ) {
    const result = await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: params.planId ?? 'basic',
      interval: params.interval ?? 'month',
      collectionMethod: 'charge_automatically',
      urls,
      ...(params.promotionCode !== undefined
        ? { promotionCode: params.promotionCode }
        : {}),
      ...(params.couponId !== undefined ? { couponId: params.couponId } : {}),
    });

    expect(result.type).toBe('redirect');

    const payment = ctx.hosted.at(-1)!;

    await ctx.webhook([
      {
        type: 'payment_method.saved',
        referenceId: payment.referenceId,
        token: 'tok_1',
        details: { brand: 'visa', last4: '4242', expiry: '12/30' },
      },
      ...(payment.mode === 'charge_and_save'
        ? [
            {
              type: 'payment.succeeded' as const,
              referenceId: payment.referenceId,
              transactionId: 'tx_first',
              amount: payment.amount,
              currency: payment.currency,
            },
          ]
        : []),
    ]);

    return payment;
  }

  it('rejects coupons that are configured wrong', () => {
    const invalid: Coupon[] = [
      { id: 'a', name: 'A', duration: 'once' },
      {
        id: 'b',
        name: 'B',
        percentOff: 10,
        amountOff: { amount: 1, currency: 'CHF' },
        duration: 'once',
      },
      { id: 'c', name: 'C', percentOff: 120, duration: 'once' },
      { id: 'd', name: 'D', percentOff: 10, duration: { periods: 0 } },
      { id: 'e', name: 'E', percentOff: 10, duration: 'once', planIds: ['x'] },
    ];

    for (const coupon of invalid) {
      expect(() => setup({ coupons: [coupon] })).toThrow(/coupon "/);
    }

    expect(() => setup({ coupons: [coupons[0]!, { ...coupons[0]! }] })).toThrow(
      /own id/,
    );
  });

  it('discounts the first periods of a code and counts the redemption', async () => {
    const code = await ctx.subs.createPromotionCode({
      couponId: 'welcome',
      code: 'welcome50',
    });

    expect(code).toMatchObject({ code: 'WELCOME50', timesRedeemed: 0 });

    const payment = await subscribeCard({ promotionCode: '  Welcome50 ' });

    expect(payment).toMatchObject({ mode: 'charge_and_save', amount: 500 });
    expect((await ctx.subs.getPromotionCode('welcome50'))?.timesRedeemed).toBe(
      1,
    );

    const [first] = ctx.database.tables.invoice;

    expect(first?.lines).toEqual([
      expect.objectContaining({ amount: 1000, planId: 'basic' }),
      expect.objectContaining({
        amount: -500,
        couponId: 'welcome',
        description: 'Welcome (−50 %)',
      }),
    ]);
    expect(first).toMatchObject({ status: 'paid', total: 500 });

    // periods 2 and 3 discounted, period 4 at the full price
    for (const days of [28, 31, 30]) {
      ctx.advance(days);
      await ctx.subs.runDue();
    }

    expect(ctx.charges.map((charge) => charge.amount)).toEqual([
      500, 500, 1000,
    ]);

    const overview = await ctx.subs.getOverview('acc_1');

    expect(overview.subscription?.discount).toBeNull();
    expect(ctx.database.tables.invoice).toHaveLength(4);
  });

  it('refuses codes that are unknown, for someone else, expired or used up', async () => {
    await ctx.subs.createPromotionCode({
      couponId: 'welcome',
      code: 'PERSONAL',
      email: 'other@verein.ch',
    });
    await ctx.subs.createPromotionCode({
      couponId: 'welcome',
      code: 'OLD',
      expiresAt: new Date('2026-01-01T00:00:00Z'),
    });
    await ctx.subs.createPromotionCode({
      couponId: 'welcome',
      code: 'OFF',
    });
    await ctx.subs.deactivatePromotionCode({ code: 'off' });

    const attempt = (promotionCode: string) =>
      ctx.subs.subscribe({
        externalId: 'acc_1',
        planId: 'basic',
        interval: 'month',
        collectionMethod: 'charge_automatically',
        urls,
        promotionCode,
      });

    await expect(attempt('NOPE')).rejects.toMatchObject({
      code: 'PROMOTION_CODE_INVALID',
    });
    await expect(attempt('x')).rejects.toMatchObject({
      code: 'PROMOTION_CODE_INVALID',
    });
    await expect(attempt('PERSONAL')).rejects.toMatchObject({
      code: 'PROMOTION_CODE_INVALID',
    });
    await expect(attempt('OFF')).rejects.toMatchObject({
      code: 'PROMOTION_CODE_INVALID',
    });
    await expect(attempt('OLD')).rejects.toMatchObject({
      code: 'PROMOTION_CODE_EXPIRED',
    });
    expect(ctx.database.tables.subscription).toHaveLength(0);
  });

  it('binds a personal code to the customer email, ignoring case', async () => {
    await ctx.subs.createPromotionCode({
      couponId: 'welcome',
      code: 'MINE',
      email: 'kasse@verein.ch',
      maxRedemptions: 1,
    });

    await subscribeCard({ promotionCode: 'mine' });

    expect(ctx.hosted[0]?.amount).toBe(500);
  });

  it('refuses a code once it was redeemed as often as allowed', async () => {
    await ctx.subs.createPromotionCode({
      couponId: 'partner',
      code: 'ONCE',
      maxRedemptions: 1,
    });
    await subscribeCard({ promotionCode: 'ONCE' });

    await ctx.subs.upsertCustomer({
      externalId: 'acc_2',
      email: 'b@verein.ch',
      name: 'B',
    });

    await expect(
      ctx.subs.subscribe({
        externalId: 'acc_2',
        planId: 'basic',
        interval: 'month',
        collectionMethod: 'send_invoice',
        urls,
        promotionCode: 'ONCE',
      }),
    ).rejects.toMatchObject({ code: 'PROMOTION_CODE_EXPIRED' });
  });

  it('refuses a coupon for another plan, interval or a second subscription', async () => {
    await ctx.subs.createPromotionCode({ couponId: 'welcome', code: 'WEL' });
    await ctx.subs.createPromotionCode({ couponId: 'partner', code: 'PAR' });

    await expect(
      ctx.subs.previewPromotionCode({
        externalId: 'acc_1',
        code: 'WEL',
        planId: 'basic',
        interval: 'year',
      }),
    ).rejects.toMatchObject({ code: 'PROMOTION_CODE_NOT_APPLICABLE' });
    await expect(
      ctx.subs.previewPromotionCode({
        externalId: 'acc_1',
        code: 'PAR',
        planId: 'pro',
        interval: 'month',
      }),
    ).rejects.toMatchObject({ code: 'PROMOTION_CODE_NOT_APPLICABLE' });

    await subscribeCard();
    await ctx.subs.cancel({ externalId: 'acc_1', immediately: true });

    await expect(
      ctx.subs.previewPromotionCode({
        externalId: 'acc_1',
        code: 'WEL',
        planId: 'basic',
        interval: 'month',
      }),
    ).rejects.toMatchObject({ code: 'PROMOTION_CODE_NOT_APPLICABLE' });
  });

  it('previews a code for a customer that has not subscribed yet', async () => {
    await ctx.subs.createPromotionCode({
      couponId: 'welcome',
      code: 'PREVIEW',
      email: 'new@verein.ch',
    });

    await expect(
      ctx.subs.previewPromotionCode({
        email: 'NEW@verein.ch',
        code: 'preview',
        planId: 'basic',
        interval: 'month',
      }),
    ).resolves.toMatchObject({
      code: 'PREVIEW',
      price: { amount: 1000, currency: 'CHF' },
      discountAmount: 500,
      discountedAmount: 500,
      periods: 3,
      trial: false,
    });
  });

  it('starts the discount after a trial', async () => {
    await ctx.subs.createPromotionCode({ couponId: 'welcome', code: 'TRY' });

    const preview = await ctx.subs.previewPromotionCode({
      externalId: 'acc_1',
      code: 'TRY',
      planId: 'trial',
      interval: 'month',
    });

    expect(preview).toMatchObject({ trial: true, discountedAmount: 1000 });

    const payment = await subscribeCard({
      planId: 'trial',
      promotionCode: 'TRY',
    });

    expect(payment).toMatchObject({ mode: 'save', amount: 100 });

    ctx.advance(14);
    await ctx.subs.runDue();

    expect(ctx.charges[0]).toMatchObject({ amount: 1000 });
    expect(
      (await ctx.subs.getOverview('acc_1')).subscription?.discount,
    ).toMatchObject({ periodsLeft: 2, currentPeriod: true });
  });

  it('settles a free period without charging and charges the next one', async () => {
    const payment = await subscribeCard({ couponId: 'free-month' });

    // nothing to pay: the checkout only saves the card
    expect(payment).toMatchObject({ mode: 'save', amount: 100 });

    const overview = await ctx.subs.getOverview('acc_1');

    expect(overview.subscription?.status).toBe('active');
    expect(overview.invoices[0]).toMatchObject({ status: 'paid', total: 0 });

    ctx.advance(28);
    await ctx.subs.runDue();

    expect(ctx.charges).toEqual([expect.objectContaining({ amount: 1000 })]);
    expect(
      (await ctx.subs.getOverview('acc_1')).subscription?.discount,
    ).toBeNull();
  });

  it('voids a free first invoice when its checkout expires', async () => {
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'charge_automatically',
      urls,
      couponId: 'free-month',
    });

    expect(ctx.database.tables.invoice[0]).toMatchObject({
      status: 'paid',
      total: 0,
    });

    ctx.advance(2);
    await ctx.subs.runDue();

    expect(ctx.database.tables.invoice[0]?.status).toBe('void');
  });

  it('counts a code only when the subscription goes live', async () => {
    await ctx.subs.createPromotionCode({ couponId: 'welcome', code: 'LATE' });
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'charge_automatically',
      urls,
      promotionCode: 'LATE',
    });

    ctx.advance(2);
    await ctx.subs.runDue();

    expect((await ctx.subs.getPromotionCode('LATE'))?.timesRedeemed).toBe(0);

    // paid after the checkout expired: still activates, now it counts
    const payment = ctx.hosted[0]!;

    await ctx.webhook([
      {
        type: 'payment.succeeded',
        referenceId: payment.referenceId,
        transactionId: 'tx_late',
        amount: payment.amount,
        currency: 'CHF',
      },
    ]);

    expect((await ctx.subs.getOverview('acc_1')).subscription?.status).toBe(
      'active',
    );
    expect((await ctx.subs.getPromotionCode('LATE'))?.timesRedeemed).toBe(1);
  });

  it('takes a fixed amount off every invoice, by invoice too', async () => {
    await ctx.subs.createPromotionCode({
      couponId: 'partner',
      code: 'PARTNER',
      maxRedemptions: 5,
    });

    const result = await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
      promotionCode: 'PARTNER',
    });

    expect(result).toMatchObject({
      type: 'subscribed',
      invoice: { total: 700 },
    });
    // live at once by invoice: counted on subscribe
    expect((await ctx.subs.getPromotionCode('PARTNER'))?.timesRedeemed).toBe(1);

    ctx.advance(28);
    await ctx.subs.runDue();

    const totals = (await ctx.subs.listInvoices('acc_1')).map(
      (invoice) => invoice.total,
    );

    expect(totals).toEqual([700, 700]);
    expect(
      (await ctx.subs.getOverview('acc_1')).subscription?.discount,
    ).toMatchObject({ periodsLeft: null, amountOff: 300, currency: 'CHF' });
  });

  it('prorates an upgrade with the discount of the period', async () => {
    await ctx.subs.createPromotionCode({
      couponId: 'welcome',
      code: 'UPGRADE',
    });
    await subscribeCard({ promotionCode: 'UPGRADE' });

    // half of the 28-day February period: credit −(1000 − 500) / 2,
    // remaining time 3000 / 2 with −50 %
    ctx.advance(14);
    const result = await ctx.subs.changePlan({
      externalId: 'acc_1',
      planId: 'pro',
      interval: 'month',
    });

    expect(result.type).toBe('changed');
    expect(ctx.charges.at(-1)).toMatchObject({ amount: 500 });

    const invoice = ctx.database.tables.invoice.at(-1);

    expect(invoice?.lines.map((line) => line.amount)).toEqual([
      -250, 1500, -750,
    ]);

    // the renewal discounts the new plan for the periods left
    ctx.advance(14);
    await ctx.subs.runDue();

    expect(ctx.charges.at(-1)).toMatchObject({ amount: 1500 });
  });

  it('counts a period whose interval the coupon is not for', async () => {
    await ctx.subs.createPromotionCode({ couponId: 'welcome', code: 'YEAR' });
    await subscribeCard({ promotionCode: 'YEAR' });

    ctx.advance(14);
    await ctx.subs.changePlan({
      externalId: 'acc_1',
      planId: 'pro',
      interval: 'year',
    });

    const invoice = ctx.database.tables.invoice.at(-1);

    // a yearly period: no discount line, but it uses up a period
    expect(invoice?.lines.map((line) => line.amount)).toEqual([-250, 30000]);
    expect(
      (await ctx.subs.getOverview('acc_1')).subscription?.discount,
    ).toMatchObject({ periodsLeft: 1, currentPeriod: false });
  });

  it('creates, lists and deactivates codes', async () => {
    const generated = await ctx.subs.createPromotionCode({
      couponId: 'welcome',
      email: ' Lead@Example.ch ',
      expiresAt: new Date('2026-02-14T00:00:00Z'),
      maxRedemptions: 1,
    });

    expect(generated.code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(generated.email).toBe('lead@example.ch');

    await expect(
      ctx.subs.createPromotionCode({
        couponId: 'welcome',
        code: generated.code,
      }),
    ).rejects.toMatchObject({ code: 'PROMOTION_CODE_EXISTS' });
    await expect(
      ctx.subs.createPromotionCode({ couponId: 'nope' }),
    ).rejects.toMatchObject({ code: 'COUPON_NOT_FOUND' });
    await expect(
      ctx.subs.createPromotionCode({ couponId: 'welcome', code: 'ä!' }),
    ).rejects.toMatchObject({ code: 'PROMOTION_CODE_INVALID' });

    expect(
      await ctx.subs.listPromotionCodes({ email: 'LEAD@example.ch' }),
    ).toEqual([expect.objectContaining({ code: generated.code })]);

    const deactivated = await ctx.subs.deactivatePromotionCode({
      code: generated.code.toLowerCase(),
    });

    expect(deactivated.active).toBe(false);
  });
});

describe('coupons – review fixes', () => {
  const coupons: Coupon[] = [
    { id: 'free-month', name: 'Free month', percentOff: 100, duration: 'once' },
    {
      id: 'welcome',
      name: 'Welcome',
      percentOff: 50,
      duration: { periods: 3 },
    },
  ];

  it('sends the receipt of a free first period once the card checkout completes', async () => {
    const ctx = setup({ coupons });

    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'charge_automatically',
      urls,
      couponId: 'free-month',
    });

    expect(ctx.events).toEqual([]);

    await ctx.webhook([
      {
        type: 'payment_method.saved',
        referenceId: ctx.hosted[0]!.referenceId,
        token: 'tok_1',
        details: { brand: 'visa', last4: '4242', expiry: '12/30' },
      },
    ]);

    expect(ctx.events.map((event) => event.type)).toEqual([
      'payment_method.updated',
      'subscription.activated',
      'invoice.created',
      'invoice.paid',
    ]);
  });

  it('never asks the database for codes when no coupons are configured', async () => {
    const database = memoryAdapter();
    const guarded = {
      ...database,
      findOne: ((model, where) => {
        if (model === 'promotionCode')
          throw new Error('no promotion code table');
        return database.findOne(model, where);
      }) as typeof database.findOne,
    };
    const ctx = setup({ database: guarded });

    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });

    await expect(
      ctx.subs.subscribe({
        externalId: 'acc_1',
        planId: 'basic',
        interval: 'month',
        collectionMethod: 'send_invoice',
        urls,
        promotionCode: 'ANY-CODE',
      }),
    ).rejects.toMatchObject({ code: 'PROMOTION_CODE_INVALID' });
    expect(await ctx.subs.listPromotionCodes()).toEqual([]);
  });

  it('sends no trial reminder when the first period costs nothing', async () => {
    const ctx = setup({ coupons });

    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'trial',
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
      couponId: 'free-month',
    });

    ctx.advance(12);
    expect((await ctx.subs.runDue()).trialReminders).toBe(0);
  });

  it('prices the period after a trial with the coupon', async () => {
    const ctx = setup({ coupons });

    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    await ctx.subs.createPromotionCode({
      couponId: 'welcome',
      code: 'TRIAL50',
    });
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'trial',
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
      promotionCode: 'TRIAL50',
    });

    const { subscription } = await ctx.subs.getOverview('acc_1');

    expect(subscription?.status).toBe('trialing');
    expect(ctx.subs.nextPeriodAmount(subscription!)).toBe(1000);
  });
});

describe('usage', () => {
  const extra = (count: number) => ({
    description: `${count} additional orders`,
    quantity: count,
    unitAmount: 120,
  });

  it('adds the usage of the ended period to the renewal and charges it with the next period', async () => {
    const asked: {
      reason: string;
      start: string;
      end: string;
      plan?: string;
    }[] = [];
    const ctx = setup({
      usage: (usage) => {
        asked.push({
          reason: usage.reason,
          start: usage.periodStart.toISOString(),
          end: usage.periodEnd.toISOString(),
          plan: usage.plan?.id,
        });
        return [extra(12)];
      },
    });
    await subscribeWithCard(ctx);
    const first = (await ctx.subs.getOverview('acc_1')).subscription!;

    ctx.advance(31);
    await Promise.all([ctx.subs.runDue(), ctx.subs.runDue()]);
    await ctx.subs.runDue();

    expect(ctx.charges).toHaveLength(1);
    expect(ctx.charges[0]).toMatchObject({ amount: 1000 + 12 * 120 });
    expect(asked[0]).toEqual({
      reason: 'renewal',
      start: first.currentPeriodStart.toISOString(),
      end: first.currentPeriodEnd.toISOString(),
      plan: 'basic',
    });

    const [renewal] = await ctx.subs.listInvoices('acc_1');

    expect(renewal).toMatchObject({
      reason: 'subscription_cycle',
      status: 'paid',
      total: 2440,
    });
    expect(renewal!.lines.map((line) => line.description)).toEqual([
      'Basic (monthly)',
      '12 additional orders',
    ]);
    expect(renewal!.lines[1]).toMatchObject({
      amount: 1440,
      usage: true,
      quantity: 12,
      unitAmount: 120,
      periodStart: first.currentPeriodStart.toISOString(),
      periodEnd: first.currentPeriodEnd.toISOString(),
    });
  });

  it('adds no line and no final invoice without usage', async () => {
    const ctx = setup({ usage: () => [extra(0)] });
    await subscribeWithCard(ctx);

    ctx.advance(31);
    await ctx.subs.runDue();
    await ctx.subs.cancel({ externalId: 'acc_1', immediately: true });
    await ctx.subs.runDue();

    const invoices = await ctx.subs.listInvoices('acc_1');

    expect(ctx.charges.map((charge) => charge.amount)).toEqual([1000]);
    expect(invoices).toHaveLength(2);
    expect(invoices[0]!.lines).toHaveLength(1);
  });

  it('charges the usage of the last period with a final invoice when the subscription ends at the period end', async () => {
    const ctx = setup({
      usage: (usage) => (usage.reason === 'end' ? [extra(5)] : []),
    });
    await subscribeWithCard(ctx);
    const first = (await ctx.subs.getOverview('acc_1')).subscription!;

    await ctx.subs.cancel({ externalId: 'acc_1' });
    ctx.advance(31);
    const summary = await ctx.subs.runDue();

    expect(summary).toMatchObject({ canceled: 1, charged: 1 });
    expect(ctx.charges).toHaveLength(1);
    expect(ctx.charges[0]).toMatchObject({ token: 'tok_1', amount: 600 });

    const [final] = await ctx.subs.listInvoices('acc_1');

    expect(final).toMatchObject({
      reason: 'subscription_final',
      status: 'paid',
      total: 600,
      periodStart: first.currentPeriodStart,
      periodEnd: first.currentPeriodEnd,
    });
    expect(
      ctx.events.filter(
        (event) =>
          event.type === 'invoice.created' &&
          event.invoice.reason === 'subscription_final',
      ),
    ).toHaveLength(1);
    expect((await ctx.subs.getEntitlements('acc_1')).planId).toBe('free');
  });

  it('invoices the usage up to an immediate cancellation and runs dunning on it', async () => {
    const periods: [string, string][] = [];
    const ctx = setup({
      usage: (usage) => {
        periods.push([
          usage.periodStart.toISOString(),
          usage.periodEnd.toISOString(),
        ]);
        return [extra(3)];
      },
    });
    await subscribeWithCard(ctx);
    const first = (await ctx.subs.getOverview('acc_1')).subscription!;

    ctx.advance(10);
    const canceledAt = new Date(ctx.clock.now);
    await ctx.subs.cancel({ externalId: 'acc_1', immediately: true });

    expect(periods).toEqual([
      [first.currentPeriodStart.toISOString(), canceledAt.toISOString()],
    ]);

    ctx.results.push({
      status: 'failed',
      error: 'Card declined',
      retryable: true,
    });
    await ctx.subs.runDue();

    const failed = ctx.events.find(
      (event) => event.type === 'invoice.payment_failed',
    );

    expect(failed).toMatchObject({ invoice: { reason: 'subscription_final' } });

    ctx.advance(1);
    await ctx.subs.runDue();

    expect(ctx.charges.map((charge) => charge.amount)).toEqual([360, 360]);
    expect((await ctx.subs.listInvoices('acc_1'))[0]).toMatchObject({
      reason: 'subscription_final',
      status: 'paid',
    });
    expect((await ctx.subs.getOverview('acc_1')).subscription).toBeNull();
  });

  it('retries the renewal when the usage cannot be read or is wrong', async () => {
    let fail: 'throw' | 'fraction' | null = 'throw';
    const ctx = setup({
      usage: () => {
        if (fail === 'throw') throw new Error('usage db down');
        if (fail === 'fraction') return [{ ...extra(1), quantity: 1.5 }];
        return [extra(1)];
      },
      logger: { info: () => undefined, error: () => undefined },
    });
    await subscribeWithCard(ctx);
    const first = (await ctx.subs.getOverview('acc_1')).subscription!;

    ctx.advance(31);
    expect((await ctx.subs.runDue()).renewed).toBe(0);
    fail = 'fraction';
    expect((await ctx.subs.runDue()).renewed).toBe(0);
    expect(
      (await ctx.subs.getOverview('acc_1')).subscription!.currentPeriodEnd,
    ).toEqual(first.currentPeriodEnd);
    expect(ctx.charges).toHaveLength(0);

    fail = null;
    expect((await ctx.subs.runDue()).renewed).toBe(1);
    expect(ctx.charges[0]).toMatchObject({ amount: 1120 });
  });

  it('invoices the usage of a period cut short by a change of interval', async () => {
    const reasons: string[] = [];
    const ctx = setup({
      usage: (usage) => {
        reasons.push(usage.reason);
        return [extra(4)];
      },
    });
    await subscribeWithCard(ctx);

    ctx.advance(10);
    const result = await ctx.subs.changePlan({
      externalId: 'acc_1',
      planId: 'pro',
      interval: 'year',
    });

    expect(reasons).toEqual(['plan_change']);
    expect(result.type).toBe('changed');
    if (result.type !== 'changed') return;
    expect(result.invoice!.lines.at(-1)).toMatchObject({
      usage: true,
      amount: 480,
    });
    expect(ctx.charges[0]!.amount).toBe(result.invoice!.total);
  });

  it('adds the usage to the invoice of an invoice subscription', async () => {
    const ctx = setup({ usage: () => [extra(2)] });
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
    });

    ctx.advance(31);
    await ctx.subs.runDue();

    const [renewal] = await ctx.subs.listInvoices('acc_1');

    expect(renewal).toMatchObject({
      reason: 'subscription_cycle',
      collectionMethod: 'send_invoice',
      status: 'open',
      total: 1240,
    });
    expect(ctx.charges).toHaveLength(0);
  });
});

describe('refunds', () => {
  function withRefunds(fail: boolean | 'unknown' = false) {
    const refunds: Parameters<NonNullable<PaymentProvider['refund']>>[0][] = [];
    const ctx = setup();

    ctx.provider.refund = (params) => {
      refunds.push(params);
      return fail
        ? Promise.reject(
            Object.assign(new Error('HTTP 502'), {
              outcomeUnknown: fail === 'unknown',
            }),
          )
        : Promise.resolve({ refundId: `rf_${refunds.length}` });
    };

    return { ctx, refunds };
  }

  it('refunds a card invoice in parts through the provider', async () => {
    const { ctx, refunds } = withRefunds();

    await subscribeWithCard(ctx);
    const invoice = ctx.database.tables.invoice[0]!;

    const first = await ctx.subs.refundInvoice({
      invoiceId: invoice.id,
      amount: 400,
      reason: 'Goodwill',
    });

    expect(refunds).toEqual([
      {
        transactionId: 'tx_first',
        amount: 400,
        currency: 'CHF',
        reason: 'Goodwill',
      },
    ]);
    expect(first.refund).toMatchObject({
      amount: 400,
      tax: 30,
      method: 'provider',
      providerRefundId: 'rf_1',
    });
    expect(first.invoice).toMatchObject({ status: 'paid', refundedTotal: 400 });

    // the rest: the VAT shares add up to the invoice's tax
    const rest = await ctx.subs.refundInvoice({ invoiceId: invoice.id });

    expect(rest.refund).toMatchObject({ amount: 600, tax: 45 });
    expect(rest.invoice.refundedTotal).toBe(1000);
    expect(
      rest.invoice.refunds?.map((entry) => entry.providerRefundId),
    ).toEqual(['rf_1', 'rf_2']);
    expect(
      ctx.events.filter((event) => event.type === 'invoice.refunded'),
    ).toHaveLength(2);

    await expect(
      ctx.subs.refundInvoice({ invoiceId: invoice.id, amount: 1 }),
    ).rejects.toMatchObject({ code: 'REFUND_TOO_HIGH' });
    // the subscription is not touched
    expect((await ctx.subs.getOverview('acc_1')).subscription?.status).toBe(
      'active',
    );
  });

  it('records a refund of a bank payment as manual', async () => {
    const { ctx, refunds } = withRefunds();

    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    const result = await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
    });
    const invoiceId =
      result.type === 'subscribed' ? result.invoice!.id : 'missing';

    await expect(ctx.subs.refundInvoice({ invoiceId })).rejects.toMatchObject({
      code: 'INVALID_STATE',
    });

    // the app's own reference of the booking: never sent to the provider
    await ctx.subs.markInvoicePaid({
      invoiceId,
      transactionId: 'BANK-2026-117',
    });
    await expect(
      ctx.subs.refundInvoice({ invoiceId, amount: 1200 }),
    ).rejects.toMatchObject({ code: 'REFUND_TOO_HIGH' });

    const { refund } = await ctx.subs.refundInvoice({ invoiceId, amount: 500 });

    expect(refund).toMatchObject({ method: 'manual', providerRefundId: null });
    expect(refunds).toHaveLength(0);
  });

  it('takes the record back when the provider refuses', async () => {
    const { ctx } = withRefunds(true);

    await subscribeWithCard(ctx);
    const invoice = ctx.database.tables.invoice[0]!;

    await expect(
      ctx.subs.refundInvoice({ invoiceId: invoice.id }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });

    expect(ctx.database.tables.invoice[0]).toMatchObject({
      refundedTotal: 0,
      refunds: [],
    });
    expect(
      ctx.events.filter((event) => event.type === 'invoice.refunded'),
    ).toHaveLength(0);

    // `manual` records it without the provider
    const { refund } = await ctx.subs.refundInvoice({
      invoiceId: invoice.id,
      manual: true,
    });

    expect(refund).toMatchObject({ method: 'manual', amount: 1000 });
  });

  it('keeps the record when the refund may have gone through', async () => {
    const { ctx, refunds } = withRefunds('unknown');

    await subscribeWithCard(ctx);
    const invoice = ctx.database.tables.invoice[0]!;

    await expect(
      ctx.subs.refundInvoice({ invoiceId: invoice.id }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(ctx.database.tables.invoice[0]).toMatchObject({
      refundedTotal: 1000,
      refunds: [expect.objectContaining({ providerRefundId: null })],
    });

    // trying again cannot pay it back twice
    await expect(
      ctx.subs.refundInvoice({ invoiceId: invoice.id }),
    ).rejects.toMatchObject({ code: 'REFUND_TOO_HIGH' });
    expect(refunds).toHaveLength(1);
  });

  it('refunds an invoice stored before 0.6 (no refund fields)', async () => {
    const { ctx } = withRefunds();

    await subscribeWithCard(ctx);
    const row = ctx.database.tables.invoice[0]! as unknown as Record<
      string,
      unknown
    >;

    delete row.refundedTotal;
    delete row.refunds;
    delete row.paidVia;

    const { invoice, refund } = await ctx.subs.refundInvoice({
      invoiceId: row.id as string,
      amount: 100,
    });

    expect(refund.method).toBe('provider');
    expect(invoice).toMatchObject({ refundedTotal: 100 });
    expect(invoice.refunds).toHaveLength(1);
  });

  it('pays back no more than was paid when two refunds run at once', async () => {
    const { ctx, refunds } = withRefunds();

    await subscribeWithCard(ctx);
    const invoice = ctx.database.tables.invoice[0]!;

    const results = await Promise.allSettled([
      ctx.subs.refundInvoice({ invoiceId: invoice.id, amount: 700 }),
      ctx.subs.refundInvoice({ invoiceId: invoice.id, amount: 700 }),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(refunds).toHaveLength(1);
    expect(ctx.database.tables.invoice[0]!.refundedTotal).toBe(700);
  });
});

describe('seats', () => {
  async function subscribeSeats(ctx: ReturnType<typeof setup>, quantity = 3) {
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });

    const result = await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
      quantity,
    });

    if (result.type !== 'subscribed') throw new Error('expected subscribed');

    return result;
  }

  it('bills the price per seat', async () => {
    const ctx = setup();
    const { subscription, invoice } = await subscribeSeats(ctx);

    expect(subscription).toMatchObject({ unitAmount: 1000, quantity: 3 });
    expect(invoice).toMatchObject({ total: 3000 });
    expect(invoice!.lines[0]).toMatchObject({
      description: '3 × Basic (monthly)',
      amount: 3000,
      quantity: 3,
      unitAmount: 1000,
    });

    await expect(
      ctx.subs.subscribe({
        externalId: 'acc_2',
        planId: 'basic',
        interval: 'month',
        collectionMethod: 'send_invoice',
        urls,
        quantity: 0,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('adds seats now (prorated) and removes them at the period end', async () => {
    const ctx = setup();
    const { invoice } = await subscribeSeats(ctx);

    await ctx.subs.markInvoicePaid({ invoiceId: invoice!.id });
    ctx.advance(14);

    const more = await ctx.subs.changePlan({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      quantity: 5,
    });

    expect(more.type).toBe('changed');
    if (more.type !== 'changed') return;

    const [unused, remaining] = more.invoice!.lines;

    expect(unused!.description).toBe('Unused time on 3 × Basic (monthly)');
    expect(remaining!.description).toBe(
      'Remaining time on 5 × Basic (monthly)',
    );
    // two seats for the half of February that is left
    expect(remaining!.amount + unused!.amount).toBe(1000);
    expect(more.subscription).toMatchObject({ quantity: 5, unitAmount: 1000 });

    // the same seats again: nothing to do
    expect(
      (
        await ctx.subs.changePlan({
          externalId: 'acc_1',
          planId: 'basic',
          interval: 'month',
        })
      ).type,
    ).toBe('unchanged');

    const fewer = await ctx.subs.changePlan({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      quantity: 2,
    });

    expect(fewer.type).toBe('scheduled');
    expect(fewer.subscription).toMatchObject({
      quantity: 5,
      scheduledQuantity: 2,
    });

    await ctx.subs.markInvoicePaid({ invoiceId: more.invoice!.id });
    ctx.advance(14);
    await ctx.subs.runDue();

    const renewed = ctx.database.tables.subscription[0]!;
    const cycle = ctx.database.tables.invoice.find(
      (entry) => entry.reason === 'subscription_cycle',
    );

    expect(renewed).toMatchObject({ quantity: 2, scheduledQuantity: null });
    expect(cycle).toMatchObject({ total: 2000 });
  });

  it('renews a subscription stored before 0.7 as one seat', async () => {
    const ctx = setup();
    const { invoice } = await subscribeSeats(ctx, 1);

    await ctx.subs.markInvoicePaid({ invoiceId: invoice!.id });

    const row = ctx.database.tables.subscription[0]! as unknown as Record<
      string,
      unknown
    >;

    delete row.quantity;
    delete row.scheduledQuantity;
    ctx.advance(29);
    await ctx.subs.runDue();

    const cycle = ctx.database.tables.invoice.find(
      (entry) => entry.reason === 'subscription_cycle',
    );

    expect(cycle).toMatchObject({ total: 1000 });
    expect(cycle!.lines[0]!.description).toBe('Basic (monthly)');
  });
});

describe('pausing', () => {
  async function subscribed(ctx: ReturnType<typeof setup>) {
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });

    const result = await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
    });

    if (result.type !== 'subscribed') throw new Error('expected subscribed');
    await ctx.subs.markInvoicePaid({ invoiceId: result.invoice!.id });

    return result.subscription;
  }

  const cycles = (ctx: ReturnType<typeof setup>) =>
    ctx.database.tables.invoice.filter(
      (invoice) => invoice.reason === 'subscription_cycle',
    );

  it('pauses at the period end and resumes on its date with a new period', async () => {
    const ctx = setup();
    const subscription = await subscribed(ctx);

    await expect(
      ctx.subs.pause({
        externalId: 'acc_1',
        resumesAt: subscription.currentPeriodEnd,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });

    const resumesAt = new Date('2026-04-15T08:00:00.000Z');
    const scheduled = await ctx.subs.pause({ externalId: 'acc_1', resumesAt });

    expect(scheduled).toMatchObject({
      status: 'active',
      pauseAt: subscription.currentPeriodEnd,
      resumesAt,
    });
    // the plan stays unlocked until the period end
    expect(await ctx.subs.hasFeature('acc_1', 'newsletter')).toBe(true);

    ctx.advance(29);
    const summary = await ctx.subs.runDue();

    expect(summary.paused).toBe(1);
    expect(ctx.database.tables.subscription[0]).toMatchObject({
      status: 'paused',
      pausedAt: subscription.currentPeriodEnd,
    });
    expect(cycles(ctx)).toHaveLength(0);
    expect(await ctx.subs.hasFeature('acc_1', 'newsletter')).toBe(false);
    await expect(
      ctx.subs.changePlan({
        externalId: 'acc_1',
        planId: 'pro',
        interval: 'month',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });

    // nothing happens during the pause
    ctx.advance(30);
    await ctx.subs.runDue();
    expect(cycles(ctx)).toHaveLength(0);

    ctx.clock.now = new Date('2026-04-15T09:00:00.000Z');
    await ctx.subs.runDue();

    const resumed = ctx.database.tables.subscription[0]!;

    expect(resumed).toMatchObject({
      status: 'active',
      pausedAt: null,
      resumesAt: null,
    });
    expect(resumed.currentPeriodStart.toISOString()).toBe(
      '2026-04-15T09:00:00.000Z',
    );
    expect(resumed.currentPeriodEnd.toISOString()).toBe(
      '2026-05-15T09:00:00.000Z',
    );
    expect(cycles(ctx)).toHaveLength(1);
    expect(ctx.events.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        'subscription.pause_scheduled',
        'subscription.paused',
        'subscription.resumed',
      ]),
    );
  });

  it('resumes by hand, and resume() takes back a scheduled pause', async () => {
    const ctx = setup();

    await subscribed(ctx);
    await ctx.subs.pause({ externalId: 'acc_1' });

    const kept = await ctx.subs.resume({ externalId: 'acc_1' });

    expect(kept).toMatchObject({ pauseAt: null, status: 'active' });

    await ctx.subs.pause({ externalId: 'acc_1' });
    ctx.advance(29);
    await ctx.subs.runDue();
    // no resume date: paused until resume()
    ctx.advance(60);
    await ctx.subs.runDue();
    expect(ctx.database.tables.subscription[0]!.status).toBe('paused');

    const resumed = await ctx.subs.resume({ externalId: 'acc_1' });

    expect(resumed.status).toBe('active');
    expect(resumed.currentPeriodStart.getTime()).toBe(ctx.clock.now.getTime());
    expect(cycles(ctx)).toHaveLength(1);
    expect(await ctx.subs.hasFeature('acc_1', 'newsletter')).toBe(true);
  });

  it('stays paused while an invoice is overdue', async () => {
    const ctx = setup();

    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    const result = await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
    });

    if (result.type !== 'subscribed') throw new Error('expected subscribed');

    await ctx.subs.pause({
      externalId: 'acc_1',
      resumesAt: new Date('2026-04-15T08:00:00.000Z'),
    });
    ctx.advance(29);
    await ctx.subs.runDue();
    ctx.advance(60);
    await ctx.subs.runDue();

    // the first invoice is still unpaid: no resume, by hand or by date
    expect(ctx.database.tables.subscription[0]!.status).toBe('paused');
    await expect(
      ctx.subs.resume({ externalId: 'acc_1' }),
    ).rejects.toMatchObject({ code: 'OVERDUE_INVOICE' });
    expect(cycles(ctx)).toHaveLength(0);

    await ctx.subs.markInvoicePaid({ invoiceId: result.invoice!.id });
    await ctx.subs.runDue();

    expect(ctx.database.tables.subscription[0]!.status).toBe('active');
    expect(cycles(ctx)).toHaveLength(1);
  });

  it('ends a paused subscription whose plan is gone when it resumes', async () => {
    const ctx = setup();

    await subscribed(ctx);
    await ctx.subs.pause({ externalId: 'acc_1' });
    ctx.advance(29);
    await ctx.subs.runDue();

    const later = createSubscriptions({
      database: ctx.database,
      provider: ctx.provider,
      plans: plans.filter((plan) => plan.id !== 'basic'),
      defaultPlanId: 'free',
      tax: { rateBps: 810 },
      now: () => new Date(ctx.clock.now),
    });
    const ended = await later.resume({ externalId: 'acc_1' });

    expect(ended.status).toBe('canceled');
  });

  it('ends a paused subscription at once when it is canceled', async () => {
    const ctx = setup();

    await subscribed(ctx);
    await ctx.subs.pause({ externalId: 'acc_1' });
    ctx.advance(29);
    await ctx.subs.runDue();

    const ended = await ctx.subs.cancel({ externalId: 'acc_1' });

    expect(ended.status).toBe('canceled');
  });

  it('only pauses an active subscription', async () => {
    const ctx = setup();

    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'trial',
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
    });

    await expect(ctx.subs.pause({ externalId: 'acc_1' })).rejects.toMatchObject(
      { code: 'INVALID_STATE' },
    );
  });
});

describe('VAT rates and rounding', () => {
  const ratedPlans: Plan[] = [
    ...plans,
    {
      id: 'epaper',
      name: 'E-Paper',
      features: [],
      limits: {},
      taxRateBps: 260,
      prices: { month: { amount: 1999, currency: 'CHF' } },
    },
  ];

  async function invoiceFor(ctx: ReturnType<typeof setup>, planId: string) {
    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });

    const result = await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId,
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
    });

    if (result.type !== 'subscribed') throw new Error('expected subscribed');

    return result.invoice!;
  }

  it('invoices a plan at its own rate', async () => {
    const ctx = setup({ plans: ratedPlans });
    const invoice = await invoiceFor(ctx, 'epaper');

    // 19.99 incl. 2.6 %: 0.51 VAT
    expect(invoice).toMatchObject({
      total: 1999,
      tax: 51,
      subtotal: 1948,
      taxRateBps: 260,
      taxes: [{ rateBps: 260, net: 1948, tax: 51 }],
      rounding: 0,
    });
    expect(invoice.lines[0]!.taxRateBps).toBe(260);
  });

  it('splits the VAT by rate when usage has another rate', async () => {
    const ctx = setup({
      plans: ratedPlans,
      usage: () => [
        {
          description: 'Print supplement',
          quantity: 1,
          unitAmount: 1000,
          taxRateBps: 810,
        },
      ],
    });
    const first = await invoiceFor(ctx, 'epaper');

    await ctx.subs.markInvoicePaid({ invoiceId: first.id });
    ctx.advance(29);
    await ctx.subs.runDue();

    const cycle = ctx.database.tables.invoice.find(
      (invoice) => invoice.reason === 'subscription_cycle',
    )!;

    expect(cycle.total).toBe(2999);
    expect(cycle.taxes).toEqual([
      { rateBps: 810, net: 925, tax: 75 },
      { rateBps: 260, net: 1948, tax: 51 },
    ]);
    expect(cycle.tax).toBe(126);
    expect(cycle.taxRateBps).toBe(260);
    expect(cycle.lines.map((line) => line.taxRateBps)).toEqual([260, 810]);
  });

  it('rounds totals in CHF to 5 Rappen', async () => {
    const ctx = setup({
      plans: ratedPlans,
      tax: { rateBps: 810, roundToFiveRappen: true },
    });
    const invoice = await invoiceFor(ctx, 'epaper');

    expect(invoice).toMatchObject({ total: 2000, rounding: 1 });
    expect(invoice.subtotal + invoice.tax + invoice.rounding).toBe(2000);
  });

  it('refuses an invalid rate', () => {
    expect(() =>
      setup({
        plans: [...plans, { ...ratedPlans.at(-1)!, taxRateBps: 8.1 }],
      }),
    ).toThrow(/taxRateBps/);
  });
});

describe('reminder fees', () => {
  it('adds a fee without VAT to the invoice with each reminder', async () => {
    const ctx = setup({ dunning: { reminderFees: [500, 2000] } });

    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    const result = await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
    });
    const invoiceId =
      result.type === 'subscribed' ? result.invoice!.id : 'missing';
    const stored = () =>
      ctx.database.tables.invoice.find((invoice) => invoice.id === invoiceId)!;

    ctx.advance(31);
    await ctx.subs.runDue();

    expect(stored()).toMatchObject({ total: 1500, tax: 75, attemptCount: 1 });
    expect(stored().lines.at(-1)).toMatchObject({
      description: 'Reminder fee (level 1)',
      amount: 500,
      taxRateBps: 0,
      reminderFee: true,
    });
    const overdue = ctx.events.find(
      (event) => event.type === 'invoice.overdue',
    );

    expect(overdue && 'invoice' in overdue && overdue.invoice.total).toBe(1500);

    ctx.advance(14);
    await ctx.subs.runDue();

    expect(stored()).toMatchObject({ total: 3500, tax: 75, attemptCount: 2 });
    expect(stored().taxes).toEqual([
      { rateBps: 810, net: 925, tax: 75 },
      { rateBps: 0, net: 2500, tax: 0 },
    ]);

    // paid with the fees: the plan unlocks
    await ctx.subs.markInvoicePaid({ invoiceId });
    expect((await ctx.subs.getOverview('acc_1')).subscription?.status).toBe(
      'active',
    );
  });

  it('keeps the issued VAT and makes a new payment link for the new total', async () => {
    const ctx = setup({ dunning: { reminderFees: [500] } });

    await ctx.subs.upsertCustomer({
      externalId: 'acc_1',
      email: 'a@b.ch',
      name: 'A',
    });
    const result = await ctx.subs.subscribe({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      collectionMethod: 'send_invoice',
      urls,
    });
    const invoiceId =
      result.type === 'subscribed' ? result.invoice!.id : 'missing';

    await ctx.subs.payInvoice({ externalId: 'acc_1', invoiceId, urls });
    expect(ctx.hosted.at(-1)?.amount).toBe(1000);

    // the VAT rate changes after the invoice was issued
    const later = createSubscriptions({
      database: ctx.database,
      provider: ctx.provider,
      plans,
      defaultPlanId: 'free',
      tax: { rateBps: 260, inclusive: false },
      dunning: { reminderFees: [500] },
      now: () => new Date(ctx.clock.now),
    });

    ctx.advance(31);
    await later.runDue();

    const stored = ctx.database.tables.invoice.find(
      (invoice) => invoice.id === invoiceId,
    )!;

    expect(stored).toMatchObject({
      subtotal: 1425,
      tax: 75,
      total: 1500,
      paymentUrl: null,
    });

    await later.payInvoice({ externalId: 'acc_1', invoiceId, urls });
    expect(ctx.hosted.at(-1)?.amount).toBe(1500);
  });

  it('refuses a fee that is not a whole number', () => {
    expect(() => setup({ dunning: { reminderFees: [12.5] } })).toThrow(
      /reminderFees/,
    );
  });
});

describe('review fixes 0.11', () => {
  /** Subscribes by invoice; the first invoice is paid unless `paid: false`. */
  async function subscribeByInvoice(
    ctx: ReturnType<typeof setup>,
    options: {
      externalId?: string;
      planId?: string;
      quantity?: number;
      paid?: boolean;
    } = {},
  ) {
    const externalId = options.externalId ?? 'acc_1';

    await ctx.subs.upsertCustomer({ externalId, email: 'a@b.ch', name: 'A' });
    const result = await ctx.subs.subscribe({
      externalId,
      planId: options.planId ?? 'basic',
      interval: 'month',
      collectionMethod: 'send_invoice',
      quantity: options.quantity,
      urls,
    });

    if (result.type !== 'subscribed' || !result.invoice) {
      throw new Error('expected an invoice');
    }

    if (options.paid !== false) {
      await ctx.subs.markInvoicePaid({ invoiceId: result.invoice.id });
    }

    return result.invoice;
  }

  const subscriptionOf = async (
    ctx: ReturnType<typeof setup>,
    externalId = 'acc_1',
  ) => (await ctx.subs.getOverview(externalId)).subscription!;

  const paid = (
    referenceId: string,
    amount: number,
    transactionId = 'tx_web',
  ): ProviderEvent => ({
    type: 'payment.succeeded',
    referenceId,
    transactionId,
    amount,
    currency: 'CHF',
  });

  it('books a payment made on a page from before the reminder fee', async () => {
    const closed: string[] = [];
    const fake = fakeProvider();
    const ctx = setup({
      provider: {
        ...fake.provider,
        cancelHostedPayment: (reference) => {
          closed.push(reference);
          return Promise.resolve();
        },
      },
      dunning: { reminderFees: [500, 1000] },
    });
    const invoice = await subscribeByInvoice(ctx, { paid: false });

    await ctx.subs.payInvoice({
      externalId: 'acc_1',
      invoiceId: invoice.id,
      urls,
    });
    ctx.advance(31);
    await ctx.subs.runDue();

    const page = fake.hosted.at(-1)!;

    expect(closed).toEqual(['gw_1']);
    expect(ctx.database.tables.invoice[0]?.total).toBe(1500);

    // the customer had it open already
    const response = await ctx.webhook([paid(page.referenceId, page.amount)]);

    expect(response.status).toBe(200);
    expect(ctx.database.tables.invoice[0]).toMatchObject({
      status: 'paid',
      total: 1000,
      subtotal: invoice.subtotal,
      tax: invoice.tax,
      taxes: invoice.taxes,
      rounding: 0,
      lines: invoice.lines,
    });
    expect((await subscriptionOf(ctx)).status).toBe('active');
  });

  it('reports a payment of another amount and keeps the invoice open', async () => {
    const ctx = setup({ dunning: { reminderFees: [500] } });
    const invoice = await subscribeByInvoice(ctx, { paid: false });

    ctx.advance(31);
    await ctx.subs.runDue();
    await ctx.webhook([paid(`in_${invoice.id}_link`, 1200)]);

    expect(ctx.database.tables.invoice[0]).toMatchObject({
      status: 'open',
      total: 1500,
    });
    expect(ctx.events.at(-1)).toMatchObject({
      type: 'payment.unexpected',
      reason: 'amount_mismatch',
      amount: 1200,
    });
  });

  it('refuses a payment link while the card is being charged', async () => {
    const ctx = setup();
    await subscribeWithCard(ctx);
    ctx.advance(29);

    const charge = ctx.provider.chargeToken.bind(ctx.provider);
    const attempts: unknown[] = [];

    ctx.provider.chargeToken = async (params) => {
      const invoice = ctx.database.tables.invoice.find(
        (row) => row.status === 'open',
      )!;

      attempts.push(
        await ctx.subs
          .payInvoice({ externalId: 'acc_1', invoiceId: invoice.id, urls })
          .catch((error: { code: string }) => error.code),
      );
      // a new card can be saved, without paying the invoice a second time
      await ctx.subs.updatePaymentMethod({ externalId: 'acc_1', urls });

      return charge(params);
    };

    await ctx.subs.runDue();

    expect(attempts).toEqual(['BUSY']);
    expect(ctx.hosted.at(-1)?.mode).toBe('save');
  });

  it('moves a scheduled pause with the period, or withdraws it', async () => {
    const ctx = setup();
    await subscribeByInvoice(ctx);
    await ctx.subs.pause({ externalId: 'acc_1' });
    await ctx.subs.changePlan({
      externalId: 'acc_1',
      planId: 'pro',
      interval: 'year',
    });

    const moved = await subscriptionOf(ctx);
    expect(moved.pauseAt).toEqual(moved.currentPeriodEnd);

    const other = setup();
    await subscribeByInvoice(other);
    await other.subs.pause({
      externalId: 'acc_1',
      resumesAt: new Date('2026-04-15T08:00:00.000Z'),
    });
    await other.subs.changePlan({
      externalId: 'acc_1',
      planId: 'pro',
      interval: 'year',
    });

    expect(await subscriptionOf(other)).toMatchObject({
      pauseAt: null,
      resumesAt: null,
    });
  });

  it('resumes paused subscriptions behind ones that wait for a payment', async () => {
    const ctx = setup();

    for (const externalId of ['acc_1', 'acc_2', 'acc_3']) {
      const invoice = await subscribeByInvoice(ctx, {
        externalId,
        paid: externalId === 'acc_3',
      });
      await ctx.subs.pause({
        externalId,
        resumesAt: new Date('2026-03-20T08:00:00.000Z'),
      });

      if (externalId !== 'acc_3') {
        expect(invoice.status).toBe('open');
      }
    }

    ctx.clock.now = new Date('2026-03-01T10:00:00.000Z');
    await ctx.subs.runDue();
    ctx.clock.now = new Date('2026-03-21T10:00:00.000Z');

    // drop the dunning state: only the pause matters here
    for (const row of ctx.database.tables.subscription) {
      expect(['paused', 'past_due']).toContain(row.status);
      row.status = 'paused';
    }

    for (const row of ctx.database.tables.invoice) row.nextAttemptAt = null;

    const summary = await ctx.subs.runDue({ limit: 1 });

    expect(summary.renewed).toBe(1);
    expect((await subscriptionOf(ctx, 'acc_3')).status).toBe('active');
    expect((await subscriptionOf(ctx, 'acc_1')).status).toBe('paused');

    // the blocked ones do not count as a full batch
    ctx.advance(-0.01);
    expect((await ctx.subs.runDue({ limit: 1 })).saturated).toBe(false);
  });

  it('leaves the grace days between two reminders when runDue was down', async () => {
    const ctx = setup({ dunning: { reminderFees: [500, 2000] } });
    await subscribeByInvoice(ctx, { paid: false });

    ctx.advance(75);
    await ctx.subs.runDue();
    ctx.advance(0.01);
    await ctx.subs.runDue();

    const overdue = () =>
      ctx.events.filter((event) => event.type === 'invoice.overdue').length;

    expect(overdue()).toBe(1);
    expect((await subscriptionOf(ctx)).status).toBe('past_due');

    ctx.advance(15);
    await ctx.subs.runDue();
    expect(overdue()).toBe(2);
    expect((await subscriptionOf(ctx)).status).toBe('unpaid');
  });

  it('changes the card and the seats of plans that are not sold any more', async () => {
    const ctx = setup();
    await subscribeWithCard(ctx);

    const withPlans = (next: Plan[]) =>
      createSubscriptions({
        database: ctx.database,
        provider: ctx.provider,
        plans: next,
        defaultPlanId: 'free',
        now: () => new Date(ctx.clock.now),
      });

    await expect(
      withPlans(
        plans.filter((plan) => plan.id !== 'basic'),
      ).updatePaymentMethod({ externalId: 'acc_1', urls }),
    ).resolves.toMatchObject({ url: expect.any(String) as string });

    const hidden = withPlans(
      plans.map((plan) =>
        plan.id === 'basic' ? { ...plan, hidden: true } : plan,
      ),
    );

    await expect(
      hidden.changePlan({
        externalId: 'acc_1',
        planId: 'basic',
        interval: 'month',
        quantity: 5,
      }),
    ).resolves.toMatchObject({ type: 'changed' });
    await expect(
      hidden.changePlan({
        externalId: 'acc_1',
        planId: 'basic',
        interval: 'year',
      }),
    ).rejects.toMatchObject({ code: 'PLAN_NOT_PURCHASABLE' });
  });

  it('emits subscription.updated when the current plan withdraws a cancellation', async () => {
    const ctx = setup();
    await subscribeByInvoice(ctx);
    await ctx.subs.cancel({ externalId: 'acc_1' });

    const change = () =>
      ctx.subs.changePlan({
        externalId: 'acc_1',
        planId: 'basic',
        interval: 'month',
      });
    const updates = () =>
      ctx.events.filter((event) => event.type === 'subscription.updated')
        .length;
    const before = updates();

    expect((await change()).type).toBe('unchanged');
    expect(updates()).toBe(before + 1);

    // nothing to withdraw, nothing to report
    await change();
    expect(updates()).toBe(before + 1);
  });

  it('keeps the subscription when its final invoice cannot be created', async () => {
    const usage = () => [
      { description: 'Orders', quantity: 3, unitAmount: 100 },
    ];
    const ctx = setup({ usage });
    await subscribeByInvoice(ctx);
    ctx.advance(3);

    const create = ctx.database.transaction!.bind(ctx.database);
    let fail = true;

    ctx.database.transaction = (fn) =>
      create((tx) =>
        fn({
          ...tx,
          create: (model, data) =>
            fail && model === 'invoice'
              ? Promise.reject(new Error('connection lost'))
              : tx.create(model, data),
        }),
      );

    await expect(
      ctx.subs.cancel({ externalId: 'acc_1', immediately: true }),
    ).rejects.toThrow('connection lost');
    expect((await subscriptionOf(ctx)).status).toBe('active');

    fail = false;
    await ctx.subs.cancel({ externalId: 'acc_1', immediately: true });
    expect(ctx.database.tables.invoice.at(-1)).toMatchObject({
      reason: 'subscription_final',
      total: 300,
    });
  });

  describe('refunds made at the provider', () => {
    const refunded = (
      referenceId: string,
      transactionId: string,
      fields: Partial<Extract<ProviderEvent, { type: 'payment.refunded' }>>,
    ): ProviderEvent => ({
      type: 'payment.refunded',
      referenceId,
      transactionId,
      refundId: 're_1',
      amount: 400,
      currency: 'CHF',
      chargeback: false,
      ...fields,
    });

    it('records them once, up to what was paid', async () => {
      const ctx = setup();
      await subscribeWithCard(ctx);
      const reference = ctx.hosted[0]!.referenceId;
      const event = refunded(reference, 'tx_first', {});

      await ctx.webhook([event]);
      await ctx.webhook([event]);

      const invoice = () => ctx.database.tables.invoice[0]!;

      expect(invoice()).toMatchObject({ status: 'paid', refundedTotal: 400 });

      await ctx.webhook([
        refunded(reference, 'tx_first', {
          refundId: 're_2',
          amount: 1000,
          chargeback: true,
        }),
      ]);

      expect(invoice().refundedTotal).toBe(1000);
      expect(invoice().refunds?.[1]).toMatchObject({
        amount: 600,
        chargeback: true,
        providerRefundId: 're_2',
      });
      expect(
        invoice().refunds!.reduce((sum, entry) => sum + entry.tax, 0),
      ).toBe(invoice().tax);
      expect(
        ctx.events.filter((entry) => entry.type === 'invoice.refunded'),
      ).toHaveLength(2);
    });

    it('recognises its own refund and ignores other payments', async () => {
      const ctx = setup();
      ctx.provider.refund = () => Promise.resolve({ refundId: 'tx_first' });
      await subscribeWithCard(ctx);
      const reference = ctx.hosted[0]!.referenceId;
      const invoiceId = ctx.database.tables.invoice[0]!.id;

      await ctx.subs.refundInvoice({ invoiceId, amount: 400 });
      await ctx.webhook([
        refunded(reference, 'tx_first', { refundId: 're_9' }),
        refunded(reference, 'tx_other', { refundId: 're_10' }),
      ]);

      expect(ctx.database.tables.invoice[0]).toMatchObject({
        refundedTotal: 400,
        refunds: [{ providerRefundId: 're_9' }],
      });
    });

    it('keeps the refund id when the notification is faster', async () => {
      const ctx = setup();
      await subscribeWithCard(ctx);
      const reference = ctx.hosted[0]!.referenceId;
      const invoiceId = ctx.database.tables.invoice[0]!.id;
      const event = refunded(reference, 'tx_first', { refundId: 're_9' });

      ctx.provider.refund = async () => {
        await ctx.webhook([event]);

        return { refundId: 'tx_first' };
      };

      const { refund } = await ctx.subs.refundInvoice({
        invoiceId,
        amount: 400,
      });
      await ctx.webhook([event]);

      expect(refund.providerRefundId).toBe('re_9');
      expect(ctx.database.tables.invoice[0]).toMatchObject({
        refundedTotal: 400,
        refunds: [{ providerRefundId: 're_9' }],
      });
    });
  });
});
