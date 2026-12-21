// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { memoryAdapter } from '../adapters/memory';
import { type SubscriptionsOptions, createSubscriptions } from '../engine';
import { createSubscriptionsHandler } from '../http/handler';
import type { PaymentProvider } from '../provider';
import type { Plan } from '../types';
import { BillingPortal } from './billing-portal';
import { createBillingClient } from './client';

const plans: Plan[] = [
  { id: 'free', name: 'Free', features: [], limits: {}, prices: {} },
  {
    id: 'basic',
    name: 'Basic',
    features: [],
    limits: {},
    prices: {
      month: { amount: 1000, currency: 'CHF' },
      year: { amount: 10000, currency: 'CHF' },
    },
  },
  {
    id: 'books',
    name: 'Books',
    features: [],
    limits: {},
    taxRateBps: 260,
    prices: { month: { amount: 5000, currency: 'CHF' } },
  },
];

const provider: PaymentProvider = {
  id: 'fake',
  createHostedPayment: () =>
    Promise.resolve({ url: 'https://pay.example/1', reference: 'gw' }),
  chargeToken: () =>
    Promise.resolve({ status: 'succeeded', transactionId: 'tx' }),
  parseWebhook: () => Promise.resolve([]),
};

/** The real engine and API behind the portal. */
async function setup(options: Partial<SubscriptionsOptions> = {}) {
  const clock = { now: new Date('2026-01-31T10:00:00.000Z') };
  const subs = createSubscriptions({
    database: memoryAdapter(),
    provider,
    plans,
    defaultPlanId: 'free',
    now: () => new Date(clock.now),
    ...options,
  });
  const customer = { externalId: 'acc_1', email: 'a@b.ch', name: 'A' };
  const handler = createSubscriptionsHandler({
    subscriptions: subs,
    basePath: '/api/billing',
    authorize: () => customer,
    returnUrl: () => '/billing',
    collectionMethods: ['charge_automatically', 'send_invoice'],
  });
  const client = createBillingClient({
    baseUrl: 'https://app.example/api/billing',
    fetch: (input, init) => handler(new Request(input, init)),
  });

  await subs.upsertCustomer(customer);

  const subscribe = async (planId = 'basic', quantity = 1, code?: string) => {
    const result = await subs.subscribe({
      externalId: 'acc_1',
      planId,
      interval: 'month',
      collectionMethod: 'send_invoice',
      quantity,
      promotionCode: code,
      urls: { successUrl: 'https://a', cancelUrl: 'https://a' },
    });

    if (result.type === 'subscribed' && result.invoice?.status === 'open') {
      await subs.markInvoicePaid({ invoiceId: result.invoice.id });
    }
  };
  const status = async () =>
    (await subs.getOverview('acc_1')).subscription?.status ?? null;
  const show = () => render(<BillingPortal client={client} locale="de" />);

  return { subs, clock, subscribe, status, show };
}

beforeEach(() => {
  // jsdom has no modal dialogs
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
});

afterEach(cleanup);

describe('BillingPortal', () => {
  it('subscribes by invoice', async () => {
    const { show, status } = await setup();
    show();

    fireEvent.click((await screen.findAllByText('Plan wählen'))[0]!);
    fireEvent.click(screen.getByLabelText(/^Rechnung/));
    fireEvent.click(screen.getByText('Kostenpflichtig buchen'));

    await screen.findByText('Dein Plan: Basic');
    expect(await status()).toBe('active');
  });

  it('cancels a paused subscription at once and explains the locked plans', async () => {
    const { subs, clock, subscribe, status, show } = await setup();
    await subscribe();
    await subs.pause({ externalId: 'acc_1' });
    clock.now = new Date('2026-03-01T10:00:00.000Z');
    await subs.runDue();
    show();

    await screen.findByText('Setze dein Abo fort, um den Plan zu wechseln.');
    for (const button of screen.getAllByText('Plan wählen')) {
      expect(button).toHaveProperty('disabled', true);
    }

    fireEvent.click(screen.getByText('Abo kündigen'));
    screen.getByText(/Dein Abo endet sofort/);
    fireEvent.click(screen.getByText('Kündigen'));

    await waitFor(async () => expect(await status()).toBeNull());
  });

  it('lets the customer cancel a locked subscription', async () => {
    const { subs, clock, subscribe, status, show } = await setup();
    await subscribe();

    for (const day of ['2026-03-01', '2026-04-01', '2026-04-20']) {
      clock.now = new Date(`${day}T10:00:00.000Z`);
      await subs.runDue();
    }

    expect(await status()).toBe('unpaid');
    show();

    fireEvent.click(await screen.findByText('Abo kündigen'));
    screen.getByText(/Offene Rechnungen bleiben geschuldet/);
    fireEvent.click(screen.getByText('Kündigen'));
    await waitFor(async () => expect(await status()).toBeNull());
  });

  it('shows the seats and a scheduled reduction, not a change of plan', async () => {
    const { subs, subscribe, show } = await setup();
    await subscribe('basic', 5);
    await subs.changePlan({
      externalId: 'acc_1',
      planId: 'basic',
      interval: 'month',
      quantity: 2,
    });
    show();

    await screen.findByText('5 Einheiten.');
    screen.getByText(/zahlst du noch für 2 Einheiten/);
    expect(screen.queryByText(/wechselst du auf/)).toBeNull();

    fireEvent.click(screen.getByText('Wechsel zurücknehmen'));
    await waitFor(() =>
      expect(screen.queryByText(/noch für 2 Einheiten/)).toBeNull(),
    );
  });

  it('shows a fixed discount at the VAT rate of the plan', async () => {
    const { subs, subscribe, show } = await setup({
      tax: { rateBps: 810, inclusive: false },
      coupons: [
        {
          id: 'ten',
          name: 'Start',
          amountOff: { amount: 1000, currency: 'CHF' },
          duration: 'forever',
        },
      ],
    });
    await subs.createPromotionCode({ code: 'START', couponId: 'ten' });
    await subscribe('books', 1, 'START');
    show();

    const text = await screen.findByText(/Gutschein «Start»/);

    // 10.00 + 2.6 % VAT
    expect(text.textContent).toContain('10.26');
  });
});
