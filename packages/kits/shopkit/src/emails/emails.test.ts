import { describe, expect, it } from 'vitest';

import { memoryAdapter } from '../adapters/memory';
import { createShop } from '../engine';
import type { ShopEvent } from '../types';
import {
  type ShopEmailMessage,
  createEmailNotifier,
  renderShopEmail,
} from './index';

async function setup(merchant = false) {
  const sent: ShopEmailMessage[] = [];
  /** Emails to this address fail. */
  const fail = { to: '' };
  const notify = createEmailNotifier({
    shopName: 'Rösterei <Bern>',
    send: (message) => {
      if (message.to === fail.to) throw new Error('mail server down');
      sent.push(message);
    },
    links: {
      order: (order) =>
        `https://shop.example/o/${order.id}?token=${order.accessToken}`,
      receipt: (order) => `https://shop.example/r/${order.id}`,
      shop: () => 'https://shop.example',
      admin: (order) => `https://admin.example/orders/${order.id}`,
    },
    merchant: merchant
      ? { email: 'laden@example.ch', locale: 'de' }
      : undefined,
  });
  const events: ShopEvent[] = [];
  const shop = createShop({
    database: memoryAdapter(),
    shipping: { rates: [{ id: 'post', name: 'PostPac Economy', amount: 900 }] },
    lowStockThreshold: 1,
    onEvent: async (event) => {
      events.push(event);
      await notify(event);
    },
  });
  const product = await shop.createProduct({
    slug: 'kaffee',
    name: 'Kaffee',
    variants: [{ sku: 'KAF', name: '500 g', price: 1_890, stock: 3 }],
  });
  const voucher = await shop.createProduct({
    slug: 'gutschein',
    name: 'Gutschein',
    kind: 'gift_card',
    variants: [{ sku: 'GC', price: 5_000 }],
  });
  const ebook = await shop.createProduct({
    slug: 'routen',
    name: 'Routen',
    kind: 'digital',
    downloads: [{ name: 'Routen.pdf', key: 'pdf/routen.pdf' }],
    variants: [{ sku: 'PDF', price: 1_000 }],
  });

  async function order(
    locale: string,
    variantId = product.variants[0]!.id,
    code?: string,
  ) {
    const cart = await shop.createCart({ locale });

    await shop.addToCart(cart.token, { variantId, quantity: 2 });
    await shop.updateCartDetails(cart.token, {
      email: 'anna@example.ch',
      shippingRateId: 'post',
      shippingAddress: {
        name: 'Anna <Muster>',
        line1: 'Weg 1',
        postalCode: '3000',
        city: 'Bern',
      },
    });
    if (code) await shop.applyDiscountCode(cart.token, code);

    return (
      await shop.checkout({ token: cart.token, paymentMethod: 'invoice' })
    ).order;
  }

  return {
    sent,
    fail,
    notify,
    shop,
    order,
    events,
    voucherId: voucher.variants[0]!.id,
    ebookId: ebook.variants[0]!.id,
  };
}

describe('createEmailNotifier', () => {
  it('sends the downloads once a digital order is paid', async () => {
    const { sent, shop, order, ebookId } = await setup();
    const placed = await order('de', ebookId);

    await shop.markPaid({ orderId: placed.id });

    expect(sent.map((email) => email.subject)).toEqual([
      `Deine Bestellung ${placed.number} bei Rösterei <Bern>`,
      `Zahlung erhalten – Bestellung ${placed.number}`,
      `Deine Downloads – Bestellung ${placed.number}`,
    ]);
    expect(sent[2]!.text).toContain('2 × Routen');
    expect(sent[2]!.html).toContain(`https://shop.example/o/${placed.id}`);
  });

  it('confirms invoice orders with the invoice link and escapes text', async () => {
    const { sent, order } = await setup();
    const placed = await order('fr');

    expect(sent).toHaveLength(1);

    const email = sent[0]!;

    expect(email.to).toBe('anna@example.ch');
    expect(email.subject).toBe(
      `Ta commande ${placed.number} chez Rösterei <Bern>`,
    );
    expect(email.html).toContain(`https://shop.example/r/${placed.id}`);
    expect(email.html).toContain('Anna &lt;Muster&gt;');
    expect(email.html).not.toContain('<Muster>');
    expect(email.text).toContain('2 × Kaffee – 500 g');
    // fr-CH puts the currency last
    expect(email.text).toMatch(/37\.80\sCHF/);
  });

  it('sends payment, shipping, refund and reminder emails', async () => {
    const { sent, shop, order } = await setup();
    const placed = await order('de');

    await shop.markPaid({ orderId: placed.id });
    await shop.markShipped({
      orderId: placed.id,
      trackingNumber: '99.00.1',
      trackingUrl: 'https://service.post.ch/track?id=99.00.1',
    });
    await shop.refundOrder({ orderId: placed.id, amount: 500 });

    expect(sent.map((email) => email.subject)).toEqual([
      `Deine Bestellung ${placed.number} bei Rösterei <Bern>`,
      `Zahlung erhalten – Bestellung ${placed.number}`,
      `Deine Bestellung ${placed.number} ist unterwegs`,
      `Rückerstattung zu Bestellung ${placed.number}`,
    ]);
    expect(sent[2]?.html).toContain('https://service.post.ch/track?id=99.00.1');
    expect(sent[3]?.text).toMatch(/CHF\s?5\.00/);
  });

  it('emails gift card codes to the buyer', async () => {
    const { sent, shop, order, voucherId } = await setup();
    const placed = await order('it', voucherId);

    await shop.markPaid({ orderId: placed.id });

    const cards = sent.filter((email) =>
      email.subject.includes('buono regalo'),
    );

    expect(cards).toHaveLength(2);
    expect(cards[0]?.text).toMatch(
      /[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/,
    );
  });

  it('copies the merchant on new orders and low stock', async () => {
    const { sent, order } = await setup(true);
    const placed = await order('en');

    const merchant = sent.filter((email) => email.to === 'laden@example.ch');

    expect(merchant.map((email) => email.subject)).toEqual([
      'Wenig Lager: Kaffee – 500 g',
      expect.stringContaining(`Neue Bestellung ${placed.number}`),
    ]);
    expect(merchant[1]?.html).toContain(
      `https://admin.example/orders/${placed.id}`,
    );
    // what the shop needs to prepare the order, without the back office
    expect(merchant[1]?.text).toContain('2 × Kaffee – 500 g');
    expect(merchant[1]?.text).toContain(
      'Kunde: Anna <Muster>, anna@example.ch',
    );
    expect(merchant[1]?.text).toContain(
      'Lieferung an: Anna <Muster>, Weg 1, 3000 Bern',
    );
    expect(merchant[1]?.html).toContain('Anna &lt;Muster&gt;');
  });

  it('names the pickup day in the confirmation and the ready email', async () => {
    const sent: ShopEmailMessage[] = [];
    const notify = createEmailNotifier({
      shopName: 'Beck',
      send: (message) => {
        sent.push(message);
      },
      links: { order: (order) => `https://shop.example/o/${order.id}` },
    });
    const shop = createShop({
      database: memoryAdapter(),
      now: () => new Date('2026-10-15T08:00:00.000Z'),
      shipping: {
        rates: [
          {
            id: 'laden',
            name: 'Abholung im Laden',
            amount: 0,
            pickup: true,
            schedule: { leadDays: 6, timeWindows: ['07:00–09:00'] },
          },
        ],
      },
      onEvent: notify,
    });
    const product = await shop.createProduct({
      slug: 'zopf',
      name: 'Zopf',
      variants: [{ sku: 'ZOPF', price: 690, trackStock: false }],
    });
    const cart = await shop.createCart({ locale: 'fr' });

    await shop.addToCart(cart.token, {
      variantId: product.variants[0]!.id,
      quantity: 1,
    });
    await shop.updateCartDetails(cart.token, {
      email: 'anna@example.ch',
      billingAddress: {
        name: 'Anna Muster',
        line1: 'Weg 1',
        postalCode: '3000',
        city: 'Bern',
        country: 'CH',
      },
      shippingRateId: 'laden',
      fulfillmentDate: '2026-10-21',
      fulfillmentWindow: '07:00–09:00',
    });

    const { order } = await shop.checkout({
      token: cart.token,
      paymentMethod: 'invoice',
    });

    await shop.markShipped({ orderId: order.id });

    expect(sent).toHaveLength(2);
    for (const mail of sent) {
      expect(mail.text).toContain(
        'Jour de retrait: mercredi, 21.10.2026, 07:00–09:00',
      );
    }
  });

  it('shows how the total comes about', async () => {
    const { sent, shop, order } = await setup(true);

    await shop.createDiscount({ code: 'ZEHN', type: 'percent', value: 1000 });
    await order('de', undefined, 'ZEHN');

    // 37.80 − 3.80 (5 rappen) + 9.00, to the customer and to the shop
    const orders = sent.filter(({ text }) => text.includes('Zwischensumme'));

    expect(orders).toHaveLength(2);
    for (const { text } of orders) {
      expect(text).toMatch(/Zwischensumme: CHF\s37\.80/);
      expect(text).toMatch(/ZEHN.*: – CHF\s3\.78/);
      expect(text).toMatch(/PostPac Economy.*: CHF\s9\.00/);
    }
  });

  it('tells the shop about a payment that settles nothing', async () => {
    const { sent, notify, order } = await setup(true);
    const placed = await order('fr');

    sent.length = 0;
    await notify({
      type: 'payment.unexpected',
      order: placed,
      transactionId: 'tx-9',
      amount: 4_680,
      currency: 'CHF',
      reason: 'already_paid',
    });

    // only the shop, in its language
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('laden@example.ch');
    expect(sent[0]!.text).toContain('tx-9');
    expect(sent[0]!.text).toMatch(/46\.80/);
  });

  it('does not write to the customer about a chargeback', async () => {
    const { sent, notify, order } = await setup();
    const placed = await order('de');
    const refund = {
      id: 'r',
      amount: 1_000,
      method: 'provider' as const,
      reason: null,
      providerRefundId: '88',
      toPayment: 1_000,
      toGiftCards: 0,
      fromIssuedGiftCards: 0,
      createdAt: '2026-10-15T08:00:00.000Z',
    };

    sent.length = 0;
    await notify({
      type: 'order.refunded',
      order: placed,
      refund: { ...refund, chargeback: true },
    });
    expect(sent).toHaveLength(0);
    await notify({ type: 'order.refunded', order: placed, refund });
    expect(sent).toHaveLength(1);
  });

  it('sends the other emails when one fails', async () => {
    const { sent, fail, notify, order } = await setup(true);
    const placed = await order('de');

    sent.length = 0;
    fail.to = 'anna@example.ch';
    await expect(
      notify({ type: 'order.placed', order: placed }),
    ).rejects.toThrow('mail server down');
    expect(sent.map((email) => email.to)).toEqual(['laden@example.ch']);

    fail.to = 'laden@example.ch';
    await expect(
      notify({ type: 'order.placed', order: placed }),
    ).rejects.toThrow('mail server down');
    expect(sent.at(-1)!.to).toBe('anna@example.ch');
  });

  it('greets without a name when there is none', async () => {
    const { sent, notify, order } = await setup();
    const placed = await order('de');

    sent.length = 0;
    await notify({
      type: 'order.placed',
      order: {
        ...placed,
        billingAddress: { ...placed.billingAddress!, name: ' ' },
        shippingAddress: null,
      },
    });
    expect(sent[0]!.text).toMatch(/anna/);
  });

  it('renders the theme: logo, font, colors and footer lines', () => {
    const data = {
      copy: {
        subject: 'Hallo',
        heading: 'Danke',
        body: 'Text',
        cta: 'Ansehen',
      },
      shopName: 'Beck',
      customerName: 'Anna',
      ctaUrl: 'https://shop.example/o/1',
    };
    const plain = renderShopEmail(data);
    const themed = renderShopEmail(data, {
      accentColor: '#0074c8',
      theme: {
        logo: {
          url: 'https://shop.example/logo.png',
          alt: 'Beck <Logo>',
          width: 180,
          height: 30,
          href: 'https://shop.example',
        },
        fontFamily: "'Barlow',Arial,sans-serif",
        background: '#eef5fb',
        headingColor: '#005ba1',
        radius: 20,
        buttonRadius: 999,
        footer: ['Beck GmbH', 'Dorfstrasse 1, 9630 Wattwil'],
      },
    });

    expect(plain.html).not.toContain('<img');
    expect(plain.html).toContain('#f4f4f5');
    expect(themed.html).toContain(
      '<a href="https://shop.example" style="display:inline-block"><img src="https://shop.example/logo.png" alt="Beck &lt;Logo&gt;" width="180" height="30"',
    );
    expect(themed.html).toContain(
      'font-family:&#39;Barlow&#39;,Arial,sans-serif',
    );
    expect(themed.html).toContain('background:#eef5fb');
    expect(themed.html).not.toContain('#f4f4f5');
    expect(themed.html).toContain('color:#005ba1');
    expect(themed.html).toContain('border-radius:20px');
    expect(themed.html).toContain('background:#0074c8');
    expect(themed.html).toContain('border-radius:999px');
    expect(themed.html).toContain('Beck GmbH<br>Dorfstrasse 1, 9630 Wattwil');
    expect(themed.text.endsWith('Beck GmbH\nDorfstrasse 1, 9630 Wattwil')).toBe(
      true,
    );
  });
});
