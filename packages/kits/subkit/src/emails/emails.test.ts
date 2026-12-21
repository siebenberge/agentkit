import { isQRReferenceValid, isSCORReferenceValid } from 'swissqrbill/utils';
import { describe, expect, it } from 'vitest';

import { renderInvoiceHtml } from '../invoice/render';
import { swissPaymentReference } from '../invoice/swiss-qr-bill';
import type { Customer, Invoice, SubscriptionEvent } from '../types';
import {
  type BillingEmailMessage,
  createEmailNotifier,
  renderBillingEmail,
} from './index';

const customer: Customer = {
  id: 'c1',
  externalId: 'team_1',
  email: 'kasse@verein.ch',
  name: 'FC <Test>',
  address: null,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
};

const invoice: Invoice = {
  id: 'inv_1',
  number: 'MB-2026-000042',
  customerId: 'c1',
  subscriptionId: 's1',
  status: 'open',
  reason: 'subscription_cycle',
  collectionMethod: 'send_invoice',
  currency: 'CHF',
  subtotal: 17576,
  tax: 1424,
  total: 19000,
  taxRateBps: 810,
  lines: [{ description: 'Pro (yearly)', amount: 19000 }],
  billingKey: 'k',
  periodStart: new Date('2026-01-01'),
  periodEnd: new Date('2027-01-01'),
  dueAt: new Date('2026-01-31'),
  paidAt: null,
  attemptCount: 0,
  nextAttemptAt: null,
  lastError: null,
  paymentUrl: null,
  paymentReference: null,
  providerTransactionId: null,
  taxes: null,
  rounding: 0,
  paidVia: null,
  refundedTotal: 0,
  refunds: [],
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
};

describe('emails', () => {
  it('renders escaped HTML and a text version', () => {
    const email = renderBillingEmail(
      {
        kind: 'invoiceCreated',
        productName: 'Membear',
        customerName: 'FC <Test>',
        ctaUrl: 'https://app.example/billing',
        invoiceNumber: 'MB-1',
        amount: 'CHF 190.00',
      },
      { locale: 'fr' },
    );

    expect(email.subject).toBe('Nouvelle facture MB-1 de Membear');
    expect(email.html).toContain('FC &lt;Test&gt;');
    expect(email.html).not.toContain('FC <Test>');
    expect(email.text).toContain('https://app.example/billing');
  });

  it('notifies about events, with links and per-customer locale', async () => {
    const sent: BillingEmailMessage[] = [];
    const notify = createEmailNotifier({
      productName: 'Membear',
      send: (message) => {
        sent.push(message);
      },
      locale: () => 'en',
      links: {
        billing: () => 'https://app.example/billing',
        invoice: (_, inv) => `https://app.example/invoices/${inv.id}`,
      },
    });

    const created: SubscriptionEvent = {
      type: 'invoice.created',
      invoice,
      customer,
    };
    await notify(created);
    // automatic charges get no "new invoice" email
    await notify({
      ...created,
      invoice: { ...invoice, collectionMethod: 'charge_automatically' },
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: 'kasse@verein.ch',
      subject: 'New invoice MB-2026-000042 from Membear',
    });
    expect(sent[0]?.html).toContain('https://app.example/invoices/inv_1');
  });

  it('says why a subscription ended when dunning cancels it', async () => {
    const sent: BillingEmailMessage[] = [];
    const notify = createEmailNotifier({
      productName: 'Membear',
      send: (message) => {
        sent.push(message);
      },
      locale: 'de',
      links: { billing: () => 'https://app.example/billing' },
    });
    const subscription = {
      id: 's1',
      planId: 'verein',
      endedAt: new Date('2026-03-17'),
    } as Extract<
      SubscriptionEvent,
      { type: 'subscription.canceled' }
    >['subscription'];
    const uncollectible = { ...invoice, status: 'uncollectible' as const };

    // finalAction 'cancel': no "paused, pay now" email for an invoice that
    // cannot be paid any more
    await notify({
      type: 'invoice.overdue',
      invoice: uncollectible,
      customer,
      final: true,
    });
    await notify({
      type: 'invoice.payment_failed',
      invoice: uncollectible,
      customer,
      error: 'declined',
      final: true,
    });
    await notify({
      type: 'subscription.canceled',
      subscription,
      customer,
      reason: 'unpaid',
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toBe('Dein Membear-Abo wurde beendet');
    expect(sent[0]?.text).toContain('unbezahlt geblieben');
    expect(sent[0]?.text).not.toContain('pausiert');
  });

  it('sends a receipt, not a payment request, for an invoice with nothing to pay', async () => {
    const sent: BillingEmailMessage[] = [];
    const notify = createEmailNotifier({
      productName: 'Membear',
      send: (message) => {
        sent.push(message);
      },
      locale: 'en',
      links: { billing: () => 'https://app.example/billing' },
    });
    const free: Invoice = {
      ...invoice,
      status: 'paid',
      paidAt: new Date('2026-01-01'),
      subtotal: 0,
      tax: 0,
      total: 0,
    };

    await notify({ type: 'invoice.created', invoice: free, customer });
    await notify({ type: 'invoice.paid', invoice: free, customer });

    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toMatch(/We received CHF.0\.00/);
  });

  it('confirms a refund and shows it on the invoice', async () => {
    const sent: BillingEmailMessage[] = [];
    const notify = createEmailNotifier({
      productName: 'Membear',
      send: (message) => {
        sent.push(message);
      },
      locale: 'de',
      links: { billing: () => 'https://app.example/billing' },
    });
    const refund = {
      id: 'rf_1',
      amount: 4000,
      tax: 300,
      method: 'provider' as const,
      providerRefundId: 'zr_1',
      reason: null,
      createdAt: '2026-02-03T10:00:00.000Z',
    };
    const refunded: Invoice = {
      ...invoice,
      status: 'paid',
      paidAt: new Date('2026-01-01'),
      refundedTotal: 4000,
      refunds: [refund],
    };

    await notify({
      type: 'invoice.refunded',
      invoice: refunded,
      refund,
      customer,
    });

    expect(sent[0]?.subject).toBe('Rückerstattung zu Rechnung MB-2026-000042');
    expect(sent[0]?.text).toMatch(/CHF.40\.00/);
    expect(sent[0]?.text).toContain('03.02.2026');

    const html = renderInvoiceHtml({
      invoice: refunded,
      customer,
      seller: { name: 'Membear GmbH' },
      locale: 'de',
    });

    expect(html).toContain('Teilweise zurückerstattet');
    expect(html).toContain('Zurückerstattet am 03.02.2026');
    expect(html).toContain('Total nach Rückerstattung');
  });

  it('shows the VAT per rate and the rounding on the invoice', () => {
    const html = renderInvoiceHtml({
      invoice: {
        ...invoice,
        subtotal: 2873,
        tax: 126,
        total: 3000,
        rounding: 1,
        taxes: [
          { rateBps: 810, net: 925, tax: 75 },
          { rateBps: 260, net: 1948, tax: 51 },
        ],
      },
      customer,
      seller: { name: 'Membear GmbH' },
      locale: 'de',
    });

    expect(html).toContain('MWST 8.1 % auf CHF');
    expect(html).toContain('MWST 2.6 % auf CHF');
    expect(html).toContain('Rundung');
  });

  it('announces the trial and reminds before it ends', async () => {
    const sent: BillingEmailMessage[] = [];
    const notify = createEmailNotifier({
      productName: 'Membear',
      plans: [
        {
          id: 'verein',
          name: 'Verein',
          features: [],
          limits: {},
          prices: { year: { amount: 9000, currency: 'CHF' } },
          trialDays: 30,
        },
      ],
      send: (message) => {
        sent.push(message);
      },
      locale: 'de',
      links: { billing: () => 'https://app.example/billing' },
    });
    const subscription = {
      id: 's1',
      planId: 'verein',
      status: 'trialing',
      currency: 'CHF',
      currentPeriodEnd: new Date('2026-03-02T10:00:00Z'),
    } as Extract<
      SubscriptionEvent,
      { type: 'subscription.trial_will_end' }
    >['subscription'];

    await notify({ type: 'subscription.activated', subscription, customer });
    await notify({
      type: 'subscription.trial_will_end',
      subscription,
      customer,
      amount: 9000,
    });

    expect(sent.map((message) => message.subject)).toEqual([
      'Deine Membear-Testphase läuft',
      'Deine Membear-Testphase endet am 02.03.2026',
    ]);
    expect(sent[1]?.text).toContain('Verein');
    expect(sent[1]?.text).toMatch(/CHF.90\.00/);
    expect(sent[1]?.text).toContain('Testphase bis: 02.03.2026');
  });

  it('skips emails when the app returns no link', async () => {
    const sent: BillingEmailMessage[] = [];
    const notify = createEmailNotifier({
      productName: 'Membear',
      send: (message) => {
        sent.push(message);
      },
      links: { billing: () => null },
    });

    await notify({ type: 'invoice.paid', invoice, customer });

    expect(sent).toHaveLength(0);
  });
});

describe('swiss QR-bill reference', () => {
  it('builds a QR reference for QR-IBANs and an RF reference otherwise', () => {
    const qr = swissPaymentReference('MB-2026-000042', 'CH4431999123000889012');
    const scor = swissPaymentReference(
      'MB-2026-000042',
      'CH9300762011623852957',
    );

    expect(qr).toMatch(/^0{16}2026000042\d$/);
    expect(isQRReferenceValid(qr)).toBe(true);
    expect(scor).toMatch(/^RF\d{2}MB2026000042$/);
    expect(isSCORReferenceValid(scor)).toBe(true);
  });

  it('keeps QR references of numbers with letters apart', () => {
    const qrIban = 'CH4431999123000889012';
    // the default numbers: digits alone would give the same reference
    const first = swissPaymentReference('INV-20261015-A1B2C3', qrIban);
    const second = swissPaymentReference('INV-20261015-1B2C3F', qrIban);

    expect(first).not.toBe(second);
    expect(isQRReferenceValid(first)).toBe(true);
    expect(isQRReferenceValid(second)).toBe(true);

    // longer than 13 characters after the prefix: the last 13 count
    const long = swissPaymentReference('INV-2026101512-A1B2C3', qrIban);
    expect(long).toHaveLength(27);
    expect(isQRReferenceValid(long)).toBe(true);
  });
});

describe('emails 0.11', () => {
  const at = new Date('2026-12-31T10:00:00.000Z');
  const send = (messages: BillingEmailMessage[]) =>
    createEmailNotifier({
      productName: 'Acme',
      send: (message) => {
        messages.push(message);
      },
      links: { billing: () => 'https://app/billing' },
      locale: 'de',
      operator: {
        email: 'admin@acme.ch',
        locale: 'en',
        url: (_, { id }) => `https://app/admin/${id}`,
      },
    });

  it('confirms a cancellation to the customer', async () => {
    const messages: BillingEmailMessage[] = [];

    await send(messages)({
      type: 'subscription.cancel_scheduled',
      customer,
      subscription: { planId: 'Pro', currentPeriodEnd: at },
    } as SubscriptionEvent);

    expect(messages[0]).toMatchObject({
      to: 'kasse@verein.ch',
      subject: 'Kündigung deines Acme-Abos bestätigt',
    });
    expect(messages[0]?.text).toContain('31.12.2026');
  });

  it('tells the operator, not the customer, about an unexpected payment', async () => {
    const messages: BillingEmailMessage[] = [];

    await send(messages)({
      type: 'payment.unexpected',
      customer,
      invoice,
      transactionId: 'tx_9',
      amount: 19000,
      currency: 'CHF',
      reason: 'already_paid',
    });

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      to: 'admin@acme.ch',
      subject: 'Unexpected payment for invoice MB-2026-000042',
    });
    expect(messages[0]?.text).toContain('tx_9');
    expect(messages[0]?.text).toContain('The invoice was already paid.');
    expect(messages[0]?.text).toContain('https://app/admin/inv_1');
    expect(messages[0]?.text).not.toContain('Hello');
  });

  it('sends no refund email for a chargeback', async () => {
    const messages: BillingEmailMessage[] = [];

    await send(messages)({
      type: 'invoice.refunded',
      customer,
      invoice,
      refund: {
        id: 'r',
        amount: 100,
        tax: 8,
        method: 'provider',
        providerRefundId: 're',
        reason: null,
        chargeback: true,
        createdAt: at.toISOString(),
      },
    });

    expect(messages).toEqual([]);
  });

  it('prints no VAT on invoices without VAT', () => {
    const render = (fields: Partial<Invoice>, vatNumber?: string) =>
      renderInvoiceHtml({
        invoice: { ...invoice, ...fields },
        customer,
        seller: { name: 'Acme', vatNumber },
        locale: 'de',
      });
    const free = { subtotal: 19000, tax: 0, taxRateBps: 0 };

    expect(render({})).toContain('MWST 8.1 %');
    expect(render(free)).not.toContain('MWST');
    expect(render(free, 'CHE-123.456.789 MWST')).toContain('MWST 0.0 %');
  });
});
