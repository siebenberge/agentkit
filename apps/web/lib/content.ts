// Untranslated content shared by all languages: code samples,
// product names, tags. Copy lives in lib/i18n.
import type { ErrorDocKey, KitId, Status } from './i18n/types';

export const HERO_CODE = {
  'billing.ts': `
import { createSubscriptions } from '@agentkit.ch/subkit';
import { drizzleAdapter } from '@agentkit.ch/subkit/drizzle';
import { zahlsProvider } from '@agentkit.ch/subkit/zahls';
import { db, env } from './db';

export const billing = createSubscriptions({
  // your Postgres, your tables
  database: drizzleAdapter(db),
  provider: zahlsProvider({ instance: 'acme', apiKey: env.ZAHLS_KEY }),
  plans: [
    { id: 'free', name: 'Free', features: [], limits: {}, prices: {} },
    {
      id: 'pro',
      name: 'Pro',
      features: ['export'],
      limits: {},
      prices: { month: { amount: 1900, currency: 'CHF' } },
    },
  ],
  defaultPlanId: 'free',
  tax: { rateBps: 810 }, // Swiss VAT 8.1 %
});`,
  'route.ts': `
// app/api/billing/[...path]/route.ts
import {
  createSubscriptionsHandler,
  toNextJsHandler,
} from '@agentkit.ch/subkit/http';
import { billing } from '@/lib/billing';
import { getSession } from '@/lib/auth';

export const { GET, POST } = toNextJsHandler(
  createSubscriptionsHandler({
    subscriptions: billing,
    basePath: '/api/billing',
    authorize: async (request) => {
      const session = await getSession(request);
      if (!session) return null;
      const { teamId, teamName, email } = session;
      return { externalId: teamId, name: teamName, email };
    },
    returnUrl: () => 'https://acme.ch/account/billing',
  }),
);`,
  'page.tsx': `
'use client';
import { BillingPortal } from '@agentkit.ch/subkit/react';
import '@agentkit.ch/subkit/react/styles.css';

// Plans, payment methods, invoices, QR-bill – complete self-service.
export default function BillingPage() {
  return <BillingPortal baseUrl="/api/billing" locale="de" />;
}`,
  'invoice.ts': `
import { renderInvoiceHtml } from '@agentkit.ch/subkit/invoice';
import { swissQrBill } from '@agentkit.ch/subkit/swiss-qr-bill';

const html = renderInvoiceHtml({
  invoice,
  customer,
  locale: 'fr-CH', // de-CH · fr-CH · it-CH · en
  seller: { name: 'Acme AG', vatNumber: 'CHE-123.456.789 TVA' },
  // QR-IBAN → 27-digit QR reference, IBAN → RF creditor reference
  paymentSlip: swissQrBill({
    name: 'Acme AG',
    street: 'Bahnhofstrasse 1',
    postalCode: '8001',
    city: 'Zürich',
    iban: 'CH44 3199 9123 0008 8901 2',
  }),
});
// → « Facture 2026-0142 · Total TTC CHF 2 054.90 »`,
};

/** Code tabs of the shopkit page (from the README's ten-minute setup). */
export const SHOP_CODE = {
  'shop.ts': `
import { createShop } from '@agentkit.ch/shopkit';
import { drizzleAdapter } from '@agentkit.ch/shopkit/drizzle';
import { zahlsProvider } from '@agentkit.ch/shopkit/zahls';
import { db, env } from './db';

export const shop = createShop({
  // your Postgres, your tables
  database: drizzleAdapter(db),
  provider: zahlsProvider({ instance: 'acme', apiKey: env.ZAHLS_KEY }),
  tax: { inclusive: true, defaultRateBps: 810 }, // Swiss VAT 8.1 %
  shipping: {
    rates: [
      {
        id: 'post',
        name: 'PostPac Economy',
        amount: 900,
        tiers: [
          { maxWeightGrams: 2_000, amount: 900 },
          { maxWeightGrams: 10_000, amount: 1_100 },
        ],
        freeAbove: 10_000,
      },
      { id: 'pickup', name: 'Abholung im Laden', amount: 0, pickup: true },
    ],
  },
  // invoice only for signed-in customers
  invoice: { allow: ({ customerExternalId }) => customerExternalId !== null },
});`,
  'route.ts': `
// app/api/shop/[...path]/route.ts
import { createShopHandler, toNextJsHandler } from '@agentkit.ch/shopkit/http';
import { swissQrBill } from '@agentkit.ch/shopkit/swiss-qr-bill';
import { shop } from '@/lib/shop';
import { getUser } from '@/lib/auth';

export const { GET, POST } = toNextJsHandler(
  createShopHandler({
    shop,
    basePath: '/api/shop',
    identify: async (request) => {
      const user = await getUser(request); // null for guests
      return user ? { externalId: user.id, email: user.email } : null;
    },
    orderUrl: (_request, order) =>
      \`https://acme.ch/bestellung/\${order.id}?token=\${order.accessToken}\`,
    receipts: {
      seller: { name: 'Acme GmbH', vatNumber: 'CHE-123.456.789 MWST' },
      paymentSlip: swissQrBill({
        name: 'Acme GmbH',
        street: 'Bahnhofstrasse',
        buildingNumber: '1',
        postalCode: '8001',
        city: 'Zürich',
        iban: 'CH44 3199 9123 0008 8901 2',
      }),
    },
  }),
);`,
  'checkout.tsx': `
'use client';
import { Checkout, ShopProvider } from '@agentkit.ch/shopkit/react';
import '@agentkit.ch/shopkit/react/styles.css';

// Address, shipping or pickup day, TWINT or invoice – one component.
export default function CheckoutPage() {
  return (
    <ShopProvider baseUrl="/api/shop" locale="fr">
      <Checkout
        cartHref="/panier"
        orderHref={({ orderId, accessToken }) =>
          \`/commande/\${orderId}?token=\${accessToken}\`
        }
      />
    </ShopProvider>
  );
}`,
  'admin.tsx': `
'use client';
import { ShopAdmin, ShopAdminProvider } from '@agentkit.ch/shopkit/react/admin';
import '@agentkit.ch/shopkit/react/styles.css';

// Orders, products and stock, discount codes, gift cards, bank import.
// Access: your auth in createShopAdminHandler({ authorize }).
export default function AdminPage() {
  return (
    <ShopAdminProvider baseUrl="/api/shop-admin" locale="de">
      <ShopAdmin />
    </ShopAdminProvider>
  );
}`,
};

export const REPO_URL = 'https://github.com/siebenberge/agentkit';

/** `demo`: test site where the kit runs in the browser (apps/demos). */
export const KITS: {
  id: KitId;
  status: Status;
  demo?: string;
  npm: string;
  /** Reference docs (every option, method, route, event and table). */
  docs: string;
}[] = [
  {
    id: 'subkit',
    status: 'preview',
    demo: 'https://sub.agentkit.ch',
    npm: 'https://www.npmjs.com/package/@agentkit.ch/subkit',
    docs: `${REPO_URL}/tree/main/packages/kits/subkit/docs`,
  },
  {
    id: 'shopkit',
    status: 'preview',
    demo: 'https://shop.agentkit.ch',
    npm: 'https://www.npmjs.com/package/@agentkit.ch/shopkit',
    docs: `${REPO_URL}/tree/main/packages/kits/shopkit/docs`,
  },
];

/**
 * Companies that use agentkit in production, shown on the home page. Logos live
 * in `public/logos/`; `width` and `height` are the logo's aspect ratio.
 */
export const CUSTOMERS: {
  name: string;
  url: string;
  logo: string;
  width: number;
  height: number;
}[] = [
  {
    name: 'Thurbeck',
    url: 'https://www.thurbeck.ch',
    logo: '/logos/thurbeck.webp',
    width: 640,
    height: 106,
  },
  {
    name: 'Brauerei St. Johann',
    url: 'https://www.brauereistjohann.ch',
    logo: '/logos/brauerei-st-johann.svg',
    width: 510,
    height: 357,
  },
  {
    name: 'Membear',
    url: 'https://www.membear.ch',
    logo: '/logos/membear.svg',
    width: 1743,
    height: 278,
  },
];

/**
 * Coding agents that open with the setup prompt filled in. Only tools with a
 * prompt link (Cursor and Lovable document theirs); terminal agents such as
 * Claude Code or Codex take the copied prompt.
 */
export const AGENT_LINKS: { name: string; url: (prompt: string) => string }[] =
  [
    {
      name: 'Claude',
      url: (p) => `https://claude.ai/new?q=${encodeURIComponent(p)}`,
    },
    {
      name: 'ChatGPT',
      url: (p) => `https://chatgpt.com/?q=${encodeURIComponent(p)}`,
    },
    {
      name: 'Cursor',
      url: (p) =>
        `https://cursor.com/link/prompt?text=${encodeURIComponent(p)}`,
    },
    {
      name: 'Lovable',
      url: (p) => `https://lovable.dev/#prompt=${encodeURIComponent(p)}`,
    },
  ];

/** Background images of the landing page: `public/bg/<name>.webp`. */
export type SceneName =
  | 'alpine'
  | 'meadow'
  | 'lavender'
  | 'lake'
  | 'autumn'
  | 'mist'
  | 'dusk'
  | 'dawn';

/** Background of each kit: its card on the home page, its page and OG image. */
export const KIT_SCENES: Record<KitId, SceneName> = {
  subkit: 'meadow',
  shopkit: 'lake',
};

/** Sample data of the animated mocks (names, numbers, rows – not translated). */
export const MOCK = {
  customer: 'Acme AG',
  url: 'acme.ch/account/billing',
  plans: [
    { id: 'basic', name: 'Basic', price: '9.00' },
    { id: 'pro', name: 'Pro', price: '19.00' },
  ],
  invoices: [
    {
      number: '2026-0142',
      date: '15.10.2026',
      amount: '9.00',
      method: 'TWINT',
    },
    { number: '2026-0141', date: '15.09.2026', amount: '9.00', method: 'QR' },
  ],
  newInvoice: {
    number: '2026-0143',
    date: '26.10.2026',
    amount: '6.67',
    method: 'TWINT',
  },
  /** Shop cart: prices in CHF, the item names come from the dictionaries. */
  cart: {
    prices: ['29.00', '89.00'],
    shipping: '9.00',
    total: '127.00',
    order: '#1042',
  },
  /** Order through the customer MCP (line names in the dictionaries). */
  agentOrder: {
    shop: 'Rösterei Aare',
    prices: ['37.00', '12.90'],
    shipping: '9.00',
    total: '58.90',
    /** `expectedAmount` of `place_order`: the confirmed total in Rappen. */
    expectedAmount: 5890,
    order: '#1043',
  },
  /** HS-Soft (WaWiAssist): article numbers and prices, the synced order. */
  hssoft: {
    articles: [
      { number: 'A1', price: '6.80' },
      { number: 'A7', price: '5.20' },
      { number: 'A12', price: '4.50' },
    ],
    order: '#2187',
    total: '18.80',
    orderNumber: '58213',
  },
  /** Swiss Post: what the customer types, the suggestions, the label. */
  swisspost: {
    typed: 'Bahnhofst',
    streets: ['Bahnhofstrasse', 'Bahnhofplatz', 'Bahnhofquai'],
    house: '12',
    postalCode: '8001',
    city: 'Zürich',
    sender: ['Rösterei Aare', 'Aarstrasse 12', '3011 Bern'],
    // label options: layout, service code (PRZL), weight
    layout: 'A6',
    service: 'PRI',
    weight: '1.2 kg',
    tracking: '99.60.123456.00000001',
    order: '#1044',
  },
  mails: [
    { lang: 'de', subject: 'Deine Quittung für Pro', from: 'Acme AG' },
    {
      lang: 'fr',
      subject: 'Votre commande #1042 est confirmée',
      from: 'Boutique Léman',
    },
    {
      lang: 'it',
      subject: 'Promemoria: fattura 2026-0142',
      from: 'FC Lugano Nord',
    },
    { lang: 'en', subject: 'Your trial ends in 3 days', from: 'Acme AG' },
    {
      lang: 'de',
      subject: 'Zahlung fehlgeschlagen – bitte prüfen',
      from: 'Verein Pro',
    },
  ],
};

/**
 * Error codes of the kits with their HTTP status, in the order of the error
 * reference (`/errors#<kit>-<CODE>`, linked from every error). `doc` points
 * to the explanation in the dictionaries.
 */
/** `status`: several when the kit answers the code differently by route. */
const e = (code: string, status: number | number[], doc: ErrorDocKey) => ({
  code,
  statuses: typeof status === 'number' ? [status] : status,
  doc,
});

export const ERROR_CODES: Record<
  KitId,
  { code: string; statuses: number[]; doc: ErrorDocKey }[]
> = {
  subkit: [
    e('CUSTOMER_NOT_FOUND', 404, 'subkit.CUSTOMER_NOT_FOUND'),
    e('PLAN_NOT_FOUND', 404, 'subkit.PLAN_NOT_FOUND'),
    e('PLAN_NOT_PURCHASABLE', 400, 'subkit.PLAN_NOT_PURCHASABLE'),
    e('SUBSCRIPTION_EXISTS', 400, 'subkit.SUBSCRIPTION_EXISTS'),
    e('NO_SUBSCRIPTION', 400, 'subkit.NO_SUBSCRIPTION'),
    e('INVALID_STATE', 400, 'subkit.INVALID_STATE'),
    e('PAYMENT_METHOD_REQUIRED', 400, 'subkit.PAYMENT_METHOD_REQUIRED'),
    e('PAYMENT_FAILED', 400, 'subkit.PAYMENT_FAILED'),
    e('PROVIDER_UNAVAILABLE', 503, 'PROVIDER_UNAVAILABLE'),
    e('INVOICE_NOT_FOUND', 404, 'subkit.INVOICE_NOT_FOUND'),
    e('REFUND_TOO_HIGH', 400, 'subkit.REFUND_TOO_HIGH'),
    e('OVERDUE_INVOICE', 402, 'subkit.OVERDUE_INVOICE'),
    e(
      'COLLECTION_METHOD_UNAVAILABLE',
      400,
      'subkit.COLLECTION_METHOD_UNAVAILABLE',
    ),
    e('COUPON_NOT_FOUND', 404, 'subkit.COUPON_NOT_FOUND'),
    e('PROMOTION_CODE_INVALID', 400, 'subkit.PROMOTION_CODE_INVALID'),
    e('PROMOTION_CODE_EXPIRED', 400, 'subkit.PROMOTION_CODE_EXPIRED'),
    e(
      'PROMOTION_CODE_NOT_APPLICABLE',
      400,
      'subkit.PROMOTION_CODE_NOT_APPLICABLE',
    ),
    e('PROMOTION_CODE_EXISTS', 400, 'subkit.PROMOTION_CODE_EXISTS'),
    e('BUSY', 409, 'BUSY'),
    e('RATE_LIMITED', 429, 'RATE_LIMITED'),
    e('WEBHOOK_INVALID', 400, 'WEBHOOK_INVALID'),
    e('UNAUTHORIZED', 401, 'UNAUTHORIZED'),
    e('UNSUPPORTED_MEDIA_TYPE', 415, 'UNSUPPORTED_MEDIA_TYPE'),
    e('INVALID_JSON', 400, 'INVALID_JSON'),
    e('INVALID_INPUT', 400, 'INVALID_INPUT'),
    e('NOT_FOUND', 404, 'NOT_FOUND'),
    e('INTERNAL_ERROR', 500, 'INTERNAL_ERROR'),
  ],
  shopkit: [
    e('PRODUCT_NOT_FOUND', 404, 'shopkit.PRODUCT_NOT_FOUND'),
    e('VARIANT_NOT_FOUND', 404, 'shopkit.VARIANT_NOT_FOUND'),
    e('NOT_FOR_SALE', 400, 'shopkit.NOT_FOR_SALE'),
    e('OUT_OF_STOCK', 409, 'shopkit.OUT_OF_STOCK'),
    e('INVALID_QUANTITY', 400, 'shopkit.INVALID_QUANTITY'),
    e('CART_NOT_FOUND', 404, 'shopkit.CART_NOT_FOUND'),
    e('CART_EMPTY', 400, 'shopkit.CART_EMPTY'),
    e('CART_CLOSED', 409, 'shopkit.CART_CLOSED'),
    e('DISCOUNT_INVALID', 400, 'shopkit.DISCOUNT_INVALID'),
    e('DISCOUNT_NOT_APPLICABLE', 400, 'shopkit.DISCOUNT_NOT_APPLICABLE'),
    // 404 from the balance check of the storefront API
    e('GIFT_CARD_INVALID', [400, 404], 'shopkit.GIFT_CARD_INVALID'),
    e('EMAIL_REQUIRED', 400, 'shopkit.EMAIL_REQUIRED'),
    e('ADDRESS_REQUIRED', 400, 'shopkit.ADDRESS_REQUIRED'),
    e('SHIPPING_RATE_REQUIRED', 400, 'shopkit.SHIPPING_RATE_REQUIRED'),
    e('SHIPPING_RATE_UNAVAILABLE', 400, 'shopkit.SHIPPING_RATE_UNAVAILABLE'),
    e('FULFILLMENT_DATE_REQUIRED', 400, 'shopkit.FULFILLMENT_DATE_REQUIRED'),
    e(
      'FULFILLMENT_DATE_UNAVAILABLE',
      400,
      'shopkit.FULFILLMENT_DATE_UNAVAILABLE',
    ),
    e('PAYMENT_METHOD_UNAVAILABLE', 400, 'shopkit.PAYMENT_METHOD_UNAVAILABLE'),
    e('PAYMENT_METHOD_NOT_FOUND', 404, 'shopkit.PAYMENT_METHOD_NOT_FOUND'),
    e('AMOUNT_CHANGED', 409, 'shopkit.AMOUNT_CHANGED'),
    e('ORDER_NOT_FOUND', 404, 'shopkit.ORDER_NOT_FOUND'),
    e('INVALID_STATE', 409, 'shopkit.INVALID_STATE'),
    e('REFUND_TOO_HIGH', 400, 'shopkit.REFUND_TOO_HIGH'),
    e('DOWNLOAD_UNAVAILABLE', 403, 'shopkit.DOWNLOAD_UNAVAILABLE'),
    e('DUPLICATE', 409, 'shopkit.DUPLICATE'),
    e('PROVIDER_UNAVAILABLE', 503, 'PROVIDER_UNAVAILABLE'),
    e('BUSY', 409, 'BUSY'),
    e('RATE_LIMITED', 429, 'RATE_LIMITED'),
    e('WEBHOOK_INVALID', 400, 'WEBHOOK_INVALID'),
    e('NO_PAYMENT_SLIP', 400, 'shopkit.NO_PAYMENT_SLIP'),
    e('INVALID_CAMT', 400, 'shopkit.INVALID_CAMT'),
    e('HSSOFT_REJECTED', 502, 'shopkit.HSSOFT_REJECTED'),
    e('HSSOFT_UNAVAILABLE', 503, 'shopkit.HSSOFT_UNAVAILABLE'),
    e('HSSOFT_UNMAPPED', 422, 'shopkit.HSSOFT_UNMAPPED'),
    e('SWISSPOST_REJECTED', 502, 'shopkit.SWISSPOST_REJECTED'),
    e('SWISSPOST_UNAVAILABLE', 503, 'shopkit.SWISSPOST_UNAVAILABLE'),
    e('UNAUTHORIZED', 401, 'UNAUTHORIZED'),
    e('UNSUPPORTED_MEDIA_TYPE', 415, 'UNSUPPORTED_MEDIA_TYPE'),
    e('INVALID_JSON', 400, 'INVALID_JSON'),
    e('INVALID_INPUT', 400, 'INVALID_INPUT'),
    e('NOT_FOUND', 404, 'NOT_FOUND'),
    e('METHOD_NOT_ALLOWED', 405, 'shopkit.METHOD_NOT_ALLOWED'),
    e('TOO_LARGE', 413, 'shopkit.TOO_LARGE'),
    e('INTERNAL_ERROR', 500, 'INTERNAL_ERROR'),
  ],
};
