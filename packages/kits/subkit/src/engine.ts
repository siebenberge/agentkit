import type { StorageAdapter } from './adapter';
import { type BankPayment, mentionsNumber, normalizeReference } from './camt';
import { SubscriptionError } from './errors';
import {
  addDays,
  addHours,
  addIntervals,
  endOfZurichDay,
  nextPeriodEnd,
  remainingFraction,
  yearlyValue,
  zurichDayKey,
} from './periods';
import type { PaymentProvider, ProviderEvent } from './provider';
import {
  type TaxConfig,
  computeInvoiceTotals,
  grossAmount,
  roundToFive,
} from './tax';
import type {
  Address,
  BillingInterval,
  Checkout,
  CollectionMethod,
  Coupon,
  Customer,
  Entitlements,
  Invoice,
  InvoiceLine,
  InvoiceReason,
  InvoiceRefund,
  PaymentMethod,
  PendingSubscriptionEvent,
  Plan,
  PlanPrice,
  PromotionCode,
  Subscription,
  SubscriptionDiscount,
  SubscriptionEvent,
  SubscriptionStatus,
  UnexpectedPaymentReason,
} from './types';

/** Statuses that hold the customer's single "current" subscription. */
export const LIVE_STATUSES: SubscriptionStatus[] = [
  'trialing',
  'active',
  'past_due',
  'unpaid',
  'paused',
];

/** Statuses that unlock the plan's features. */
export const ENTITLED_STATUSES: SubscriptionStatus[] = [
  'trialing',
  'active',
  'past_due',
];

export type LineContext = {
  kind: 'subscription' | 'unused_time' | 'remaining_time';
  plan: Plan;
  interval: BillingInterval;
  /** Units (seats) of the subscription the line is for; `1` without seats. */
  quantity: number;
};

/** What a promotion code would give – for the checkout before subscribing. */
export type PromotionPreview = {
  code: string;
  coupon: Coupon;
  /** List price of one period. */
  price: PlanPrice;
  /** Off the first discounted period (after a trial, if there is one). */
  discountAmount: number;
  /** Price of a discounted period. */
  discountedAmount: number;
  /** Discounted periods; `null` = forever. */
  periods: number | null;
  /** The subscription starts with the plan's trial; the discount follows it. */
  trial: boolean;
};

/** The period whose usage the `usage` option is asked for. */
export type UsageContext = {
  customer: Customer;
  /** The subscription as it was during the period (plan, status, …). */
  subscription: Subscription;
  /** Plan of the period (`null` if it is no longer configured). */
  plan: Plan | null;
  /** Start of the period (inclusive). */
  periodStart: Date;
  /** End of the period (exclusive). */
  periodEnd: Date;
  /**
   * `renewal`: the period ended and the next one is invoiced; `end`: the
   * subscription ended (final invoice); `plan_change`: a change of interval
   * started a new period right away.
   */
  reason: 'renewal' | 'end' | 'plan_change';
};

/** A usage charge of a period, e.g. orders over the plan's included volume. */
export type UsageCharge = {
  /** Text of the invoice line, e.g. `12 additional orders at CHF 1.20`. */
  description: string;
  /** Whole number, `0` = no line. */
  quantity: number;
  /** Price per unit in minor units, tax included or excluded like plan prices. */
  unitAmount: number;
  /** VAT rate of the charge in basis points; default the plan's rate. */
  taxRateBps?: number;
};

export type Logger = {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
};

export type SubscriptionsOptions = {
  database: StorageAdapter;
  provider: PaymentProvider;
  plans: Plan[];
  /** Plan used for entitlements when there is no (entitled) subscription. */
  defaultPlanId: string;
  /** Discounts, redeemed with promotion codes (`createPromotionCode`). */
  coupons?: Coupon[];
  tax?: TaxConfig;
  invoices?: {
    /** Payment term of `send_invoice` invoices (default 30 days). */
    dueDays?: number;
    /** Invoice number (default `INV-YYYYMMDD-XXXXXX`). Use a DB sequence for gapless numbers. */
    generateNumber?: (ctx: {
      now: Date;
      invoiceId: string;
    }) => string | Promise<string>;
    /** Text of invoice lines / payment purposes. */
    formatLine?: (ctx: LineContext) => string;
  };
  dunning?: {
    /** Days between automatic charge attempts after a failure (default [1, 3, 5]). */
    retryDays?: number[];
    /** Days after the due date until an unpaid invoice locks the plan (default 14). */
    invoiceGraceDays?: number;
    /** What happens when dunning is exhausted (default `unpaid` = locked until paid). */
    finalAction?: 'unpaid' | 'cancel';
    /**
     * Fees added to an overdue `send_invoice` invoice per reminder, in minor
     * units without VAT: `[0, 2000]` = first reminder free, CHF 20.00 with
     * the final one. Default none.
     */
    reminderFees?: number[];
    /** Text of the fee line (default `Reminder fee (level 2)`). */
    reminderFeeText?: (level: number) => string;
  };
  trials?: {
    /**
     * Days before a trial ends that `runDue` emits
     * `subscription.trial_will_end` (default 3, `0` = never). Trials not
     * longer than this get no reminder.
     */
    reminderDays?: number;
  };
  checkout?: {
    /** Unfinished checkouts expire after this many hours (default 24). */
    expiresInHours?: number;
    /** Authorization amount when only saving a payment method (default 100 = 1.00). */
    verificationAmount?: number;
  };
  /**
   * Usage-based charges of a period that just ended (e.g. orders over the
   * included volume). Added to the renewal invoice – charged with the next
   * period's price – or, when the subscription ends, to a final invoice.
   * Return `[]` for nothing. A thrown error stops the renewal / end, which
   * `runDue` retries on its next run: keep the function deterministic for a
   * period.
   */
  usage?: (ctx: UsageContext) => UsageCharge[] | Promise<UsageCharge[]>;
  /** Called after state changes were persisted. Errors are logged, not thrown. */
  onEvent?: (event: SubscriptionEvent) => void | Promise<void>;
  logger?: Logger;
  now?: () => Date;
  generateId?: () => string;
};

export type RedirectUrls = {
  successUrl: string;
  cancelUrl: string;
  /** Defaults to `cancelUrl`. */
  failedUrl?: string;
};

export type SubscribeResult =
  | { type: 'redirect'; url: string; checkoutId: string }
  | { type: 'subscribed'; subscription: Subscription; invoice: Invoice | null };

export type ChangePlanResult =
  | { type: 'unchanged'; subscription: Subscription }
  | { type: 'scheduled'; subscription: Subscription; effectiveAt: Date }
  | { type: 'changed'; subscription: Subscription; invoice: Invoice | null };

type ReservedInvoice = { id: string; number: string };

/** Checkout / invoice of this engine a webhook refers to. */
export type WebhookReference = { kind: 'checkout' | 'invoice'; id: string };

/** Answer of an app-supplied rate limit. */
export type RateLimitDecision = {
  allowed: boolean;
  /** Sent as `Retry-After` when the request is refused. */
  retryAfterSeconds?: number;
};

/** `Retry-After` of a 429 response (none when unknown). */
export function retryAfterHeader(
  seconds: number | undefined,
): Record<string, string> {
  return seconds && seconds > 0
    ? { 'retry-after': String(Math.ceil(seconds)) }
    : {};
}

/** What `reconcileBankPayments()` did with each payment of a bank file. */
export type BankReconciliation = {
  /** Marked paid now; `overpaidBy` > 0 → refund or credit the difference. */
  paid: { payment: BankPayment; invoice: Invoice; overpaidBy: number }[];
  /** The invoice was paid before (paid twice, or the file imported again). */
  alreadyPaid: { payment: BankPayment; invoice: Invoice }[];
  /** Less than the invoice total: not marked paid – book it by hand. */
  underpaid: { payment: BankPayment; invoice: Invoice; missing: number }[];
  unmatched: {
    payment: BankPayment;
    reason: 'no_reference' | 'unknown_reference' | 'currency' | 'not_payable';
  }[];
};

export type RunDueSummary = {
  expiredCheckouts: number;
  renewed: number;
  /** Scheduled pauses that started. */
  paused: number;
  canceled: number;
  charged: number;
  failed: number;
  overdue: number;
  /** `subscription.trial_will_end` reminders emitted. */
  trialReminders: number;
  /** Charges postponed because the payment provider was unavailable. */
  postponed: number;
  /** A batch hit `limit` – more work is waiting, run again sooner. */
  saturated: boolean;
};

const CHARGE_LEASE_HOURS = 6;

const CHECKOUT_PREFIX = 'ck_';
const INVOICE_PREFIX = 'in_';

/** `in_<invoiceId>_<attempt|link>` → invoiceId (ids may contain `_`). */
function invoiceIdFromReference(referenceId: string) {
  const rest = referenceId.slice(INVOICE_PREFIX.length);
  const end = rest.lastIndexOf('_');

  return end > 0 ? rest.slice(0, end) : '';
}

const PROMOTION_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{2,39}$/;
const GENERATED_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** What customers type → how it is stored (upper case, no spaces around). */
function normalizeCode(code: string) {
  return code.trim().toUpperCase();
}

/** Discounted periods of a coupon; `null` = forever. */
function couponPeriods(coupon: Coupon) {
  if (coupon.duration === 'once') return 1;
  if (coupon.duration === 'forever') return null;

  return coupon.duration.periods;
}

function validateCoupon(coupon: Coupon, plans: Map<string, Plan>) {
  const name = `coupon "${coupon.id}"`;
  const percent = coupon.percentOff;
  const amount = coupon.amountOff;

  if ((percent === undefined) === (amount === undefined)) {
    throw new Error(`${name}: set either percentOff or amountOff`);
  }

  if (
    percent !== undefined &&
    !(Number.isInteger(percent) && percent >= 1 && percent <= 100)
  ) {
    throw new Error(`${name}: percentOff is a whole number from 1 to 100`);
  }

  if (
    amount !== undefined &&
    !(Number.isInteger(amount.amount) && amount.amount > 0)
  ) {
    throw new Error(`${name}: amountOff.amount is a positive integer`);
  }

  const periods = couponPeriods(coupon);

  if (periods !== null && !(Number.isInteger(periods) && periods >= 1)) {
    throw new Error(`${name}: duration.periods is a positive integer`);
  }

  for (const planId of coupon.planIds ?? []) {
    if (!plans.has(planId)) {
      throw new Error(`${name}: planIds contains unknown plan "${planId}"`);
    }
  }
}

function randomCode(length = 8) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));

  return Array.from(
    bytes,
    (byte) =>
      GENERATED_CODE_ALPHABET[byte % GENERATED_CODE_ALPHABET.length] ?? 'X',
  ).join('');
}

/** A VAT rate in basis points: 0 to 100 %. */
function isRateBps(value: number) {
  return Number.isInteger(value) && value >= 0 && value <= 10_000;
}

/** Units (seats) of a subscription; `1` for rows written before 0.7. */
function quantityOf(subscription: Pick<Subscription, 'quantity'>) {
  return subscription.quantity ?? 1;
}

/** What one period of the subscription costs before discounts. */
function periodAmount(subscription: Subscription) {
  return subscription.unitAmount * quantityOf(subscription);
}

/** `quantity` given by the app: a whole number from 1. */
function checkQuantity(quantity: number) {
  if (!Number.isSafeInteger(quantity) || quantity < 1) {
    throw new SubscriptionError(
      'INVALID_STATE',
      'quantity must be a whole number from 1',
    );
  }

  return quantity;
}

/** Off `base` (one period, or its prorated share) by the discount. */
function discountOff(discount: SubscriptionDiscount, base: number) {
  if (base <= 0) return 0;

  if (discount.percentOff !== null) {
    return Math.round((base * discount.percentOff) / 100);
  }

  return Math.min(base, discount.amountOff ?? 0);
}

/** The discount is for this plan, interval and currency. */
function discountAppliesTo(
  discount: SubscriptionDiscount,
  planId: string,
  interval: BillingInterval,
  currency: string,
) {
  return (
    (discount.planIds === null || discount.planIds.includes(planId)) &&
    (discount.intervals === null || discount.intervals.includes(interval)) &&
    (discount.currency === null ||
      discount.currency.toUpperCase() === currency.toUpperCase())
  );
}

export function createSubscriptions(options: SubscriptionsOptions) {
  const db = options.database;
  const provider = options.provider;
  const now = options.now ?? (() => new Date());
  const generateId = options.generateId ?? (() => crypto.randomUUID());
  const dueDays = options.invoices?.dueDays ?? 30;
  const retryDays = options.dunning?.retryDays ?? [1, 3, 5];
  const invoiceGraceDays = options.dunning?.invoiceGraceDays ?? 14;
  const finalAction = options.dunning?.finalAction ?? 'unpaid';
  const checkoutHours = options.checkout?.expiresInHours ?? 24;
  const verificationAmount = options.checkout?.verificationAmount ?? 100;
  const trialReminderDays = options.trials?.reminderDays ?? 3;
  const reminderFees = options.dunning?.reminderFees ?? [];
  const reminderFeeText =
    options.dunning?.reminderFeeText ??
    ((level: number) => `Reminder fee (level ${level})`);

  for (const fee of reminderFees) {
    if (!Number.isSafeInteger(fee) || fee < 0) {
      throw new Error(
        'dunning.reminderFees: every fee is a whole number ≥ 0 (minor units)',
      );
    }
  }
  const logger: Logger = options.logger ?? {
    info: () => undefined,
    error: (obj, msg) => console.error(msg, obj),
  };

  const plansById = new Map(options.plans.map((plan) => [plan.id, plan]));

  if (!plansById.has(options.defaultPlanId)) {
    throw new Error(`defaultPlanId "${options.defaultPlanId}" is not a plan`);
  }

  const coupons = options.coupons ?? [];
  const couponsById = new Map(coupons.map((coupon) => [coupon.id, coupon]));

  for (const coupon of coupons) validateCoupon(coupon, plansById);

  for (const plan of options.plans) {
    if (plan.taxRateBps !== undefined && !isRateBps(plan.taxRateBps)) {
      throw new Error(
        `plan "${plan.id}": taxRateBps must be a whole number from 0 to 10000`,
      );
    }
  }

  if (couponsById.size !== coupons.length) {
    throw new Error('coupons: every coupon needs its own id');
  }

  const formatLine =
    options.invoices?.formatLine ??
    ((ctx: LineContext) => {
      const period = ctx.interval === 'year' ? 'yearly' : 'monthly';
      const name =
        ctx.quantity === 1
          ? ctx.plan.name
          : `${ctx.quantity} × ${ctx.plan.name}`;

      switch (ctx.kind) {
        case 'subscription':
          return `${name} (${period})`;
        case 'unused_time':
          return `Unused time on ${name} (${period})`;
        case 'remaining_time':
          return `Remaining time on ${name} (${period})`;
      }
    });

  const generateNumber =
    options.invoices?.generateNumber ??
    (({ now: date }: { now: Date }) => {
      const day = zurichDayKey(date);
      // its own randomness: ids from `generateId` may be sequential
      const random = Array.from(crypto.getRandomValues(new Uint8Array(3)))
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('')
        .toUpperCase();

      return `INV-${day}-${random}`;
    });

  // ---------------------------------------------------------------- helpers

  async function withTransaction<R>(fn: (tx: StorageAdapter) => Promise<R>) {
    return db.transaction ? db.transaction(fn) : fn(db);
  }

  async function emit(events: PendingSubscriptionEvent[]) {
    if (!options.onEvent) return;

    for (const event of events) {
      try {
        const customer =
          event.customer ??
          (await getCustomerById(
            'subscription' in event
              ? event.subscription.customerId
              : 'invoice' in event
                ? event.invoice.customerId
                : event.paymentMethod.customerId,
          ));

        await options.onEvent({ ...event, customer });
      } catch (error) {
        logger.error(
          { error, type: event.type },
          'subscriptions: onEvent failed',
        );
      }
    }
  }

  function getPlan(planId: string) {
    const plan = plansById.get(planId);

    if (!plan) {
      throw new SubscriptionError('PLAN_NOT_FOUND', `Unknown plan "${planId}"`);
    }

    return plan;
  }

  function requirePrice(
    planId: string,
    interval: BillingInterval,
    /** The subscription to change: it may keep a plan that is hidden now. */
    current?: Subscription,
  ) {
    const plan = getPlan(planId);
    const price = plan.prices[interval];
    const keepsPlan =
      current?.planId === planId && current.interval === interval;

    if (!price || (plan.hidden && !keepsPlan)) {
      throw new SubscriptionError(
        'PLAN_NOT_PURCHASABLE',
        `Plan "${planId}" cannot be bought ${interval}ly`,
      );
    }

    return { plan, price };
  }

  async function requireCustomer(externalId: string) {
    const customer = await db.findOne('customer', [
      { field: 'externalId', value: externalId },
    ]);

    if (!customer) {
      throw new SubscriptionError(
        'CUSTOMER_NOT_FOUND',
        `No billing customer for "${externalId}"`,
      );
    }

    return customer;
  }

  async function findLiveSubscription(
    customerId: string,
    store: StorageAdapter = db,
  ) {
    const [subscription] = await store.findMany('subscription', {
      where: [
        { field: 'customerId', value: customerId },
        { field: 'status', operator: 'in', value: LIVE_STATUSES },
      ],
      sortBy: { field: 'createdAt', direction: 'desc' },
      limit: 1,
    });

    return subscription ?? null;
  }

  async function requireLiveSubscription(externalId: string) {
    const customer = await requireCustomer(externalId);
    const subscription = await findLiveSubscription(customer.id);

    if (!subscription) {
      throw new SubscriptionError('NO_SUBSCRIPTION', 'No active subscription');
    }

    return { customer, subscription };
  }

  /**
   * Id and number of an invoice that is created inside a transaction. Taken
   * before the transaction opens: a number generator with its own connection
   * (e.g. a database sequence) must not wait for a pool slot while the
   * transaction holds one. A rolled back transaction leaves a gap.
   */
  async function reserveInvoice(): Promise<ReservedInvoice> {
    const id = generateId();

    return { id, number: await generateNumber({ now: now(), invoiceId: id }) };
  }

  async function createInvoice(
    store: StorageAdapter,
    params: {
      customerId: string;
      subscriptionId: string | null;
      reason: InvoiceReason;
      collectionMethod: CollectionMethod;
      currency: string;
      lines: InvoiceLine[];
      periodStart: Date;
      periodEnd: Date;
      billingKey: string;
      /** `false` for invoices paid through a checkout. */
      schedule: boolean;
    },
    reserved?: ReservedInvoice,
  ) {
    const date = now();
    const id = reserved?.id ?? generateId();
    const { lines, totals } = invoiceTotals(params.lines, params.currency);
    const dueAt =
      params.collectionMethod === 'send_invoice'
        ? endOfZurichDay(date, dueDays)
        : date;
    // nothing to pay (a 100 % coupon): settled on creation, never charged
    const free = totals.total === 0;

    return store.create('invoice', {
      id,
      number:
        reserved?.number ??
        (await generateNumber({ now: date, invoiceId: id })),
      customerId: params.customerId,
      subscriptionId: params.subscriptionId,
      status: free ? 'paid' : 'open',
      reason: params.reason,
      collectionMethod: params.collectionMethod,
      currency: params.currency,
      ...totals,
      lines,
      billingKey: params.billingKey,
      periodStart: params.periodStart,
      periodEnd: params.periodEnd,
      dueAt,
      paidAt: free ? date : null,
      attemptCount: 0,
      nextAttemptAt: params.schedule && !free ? dueAt : null,
      lastError: null,
      paymentUrl: null,
      paymentReference: null,
      providerTransactionId: null,
      paidVia: null,
      refundedTotal: 0,
      refunds: [],
      createdAt: date,
      updatedAt: date,
    });
  }

  /**
   * Each line at its plan's (or usage charge's / fee's) rate – stored on the
   * line only when it differs from the default rate – and the totals.
   */
  function invoiceTotals(input: InvoiceLine[], currency: string) {
    const defaultRate = options.tax?.rateBps ?? 0;
    const lines = input.map((line) => {
      const rateBps =
        line.taxRateBps ??
        (line.planId ? plansById.get(line.planId)?.taxRateBps : undefined) ??
        defaultRate;

      return rateBps === defaultRate || !options.tax
        ? line
        : { ...line, taxRateBps: rateBps };
    });
    const totals = computeInvoiceTotals(
      lines.map((line) => ({
        amount: line.amount,
        rateBps: options.tax ? (line.taxRateBps ?? defaultRate) : 0,
      })),
      currency,
      options.tax,
    );

    return { lines, totals };
  }

  function subscriptionLine(
    plan: Plan,
    interval: BillingInterval,
    unitAmount: number,
    quantity: number,
    periodStart: Date,
    periodEnd: Date,
  ): InvoiceLine {
    return {
      description: formatLine({
        kind: 'subscription',
        plan,
        interval,
        quantity,
      }),
      amount: unitAmount * quantity,
      planId: plan.id,
      interval,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      ...(quantity === 1 ? {} : { quantity, unitAmount }),
    };
  }

  function discountLine(
    discount: SubscriptionDiscount,
    plan: Plan,
    interval: BillingInterval,
    amount: number,
    periodStart: Date,
    periodEnd: Date,
  ): InvoiceLine {
    return {
      // the coupon's own name (in the app's language), not `formatLine`
      description:
        discount.percentOff !== null
          ? `${discount.name} (−${discount.percentOff} %)`
          : discount.name,
      amount: -amount,
      planId: plan.id,
      interval,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      couponId: discount.couponId,
    };
  }

  /**
   * Lines of a newly invoiced period and the subscription's discount after
   * it: every invoiced period counts down `periodsLeft`, whether the coupon
   * is for the period's plan or not; a used up discount ends with the next
   * period.
   */
  function periodInvoiceLines(
    discount: SubscriptionDiscount | null | undefined,
    plan: Plan,
    interval: BillingInterval,
    price: PlanPrice,
    periodStart: Date,
    periodEnd: Date,
    quantity: number,
  ) {
    const lines = [
      subscriptionLine(
        plan,
        interval,
        price.amount,
        quantity,
        periodStart,
        periodEnd,
      ),
    ];

    if (!discount || discount.periodsLeft === 0) {
      return { lines, discount: null };
    }

    const applies = discountAppliesTo(
      discount,
      plan.id,
      interval,
      price.currency,
    );
    const off = applies ? discountOff(discount, price.amount * quantity) : 0;

    if (off > 0) {
      lines.push(
        discountLine(discount, plan, interval, off, periodStart, periodEnd),
      );
    }

    return {
      lines,
      discount: {
        ...discount,
        periodsLeft:
          discount.periodsLeft === null ? null : discount.periodsLeft - 1,
        currentPeriod: applies,
      },
    };
  }

  /** Invoice lines of the `usage` option for a period that ended. */
  async function usageLines(ctx: UsageContext): Promise<InvoiceLine[]> {
    if (!options.usage) return [];

    const charges = await options.usage(ctx);

    return charges
      .map((charge) => {
        if (!Number.isInteger(charge.quantity) || charge.quantity < 0) {
          throw new Error(
            `usage: quantity of "${charge.description}" is not a whole number ≥ 0`,
          );
        }

        if (!Number.isInteger(charge.unitAmount) || charge.unitAmount < 0) {
          throw new Error(
            `usage: unitAmount of "${charge.description}" is not a whole number ≥ 0 (minor units)`,
          );
        }

        if (charge.taxRateBps !== undefined && !isRateBps(charge.taxRateBps)) {
          throw new Error(
            `usage: taxRateBps of "${charge.description}" is not a whole number from 0 to 10000`,
          );
        }

        const line: InvoiceLine = {
          description: charge.description,
          amount: charge.quantity * charge.unitAmount,
          ...(ctx.plan
            ? { planId: ctx.plan.id, interval: ctx.subscription.interval }
            : {}),
          periodStart: ctx.periodStart.toISOString(),
          periodEnd: ctx.periodEnd.toISOString(),
          ...(charge.taxRateBps === undefined
            ? {}
            : { taxRateBps: charge.taxRateBps }),
          usage: true,
          quantity: charge.quantity,
          unitAmount: charge.unitAmount,
        };

        return line;
      })
      .filter((line) => line.amount > 0);
  }

  /**
   * What the next period of the current plan and interval will cost: the
   * subscription's price, with its coupon while periods are left and the
   * coupon is for the plan (also right after a trial).
   */
  function nextPeriodAmount(subscription: Subscription) {
    const discount = subscription.discount ?? null;

    if (
      !discount ||
      discount.periodsLeft === 0 ||
      !discountAppliesTo(
        discount,
        subscription.planId,
        subscription.interval,
        subscription.currency,
      )
    ) {
      return periodAmount(subscription);
    }

    return (
      periodAmount(subscription) -
      discountOff(discount, periodAmount(subscription))
    );
  }

  /** `invoice.created`, and `invoice.paid` for one settled on creation. */
  function invoiceCreatedEvents(
    invoice: Invoice,
    customer: Customer,
  ): PendingSubscriptionEvent[] {
    return [
      { type: 'invoice.created', invoice, customer },
      ...(invoice.status === 'paid'
        ? [{ type: 'invoice.paid' as const, invoice, customer }]
        : []),
    ];
  }

  function invoicePurpose(invoice: Invoice) {
    return `${invoice.number} – ${invoice.lines[0]?.description ?? ''}`.trim();
  }

  async function getCustomerById(customerId: string) {
    const customer = await db.findOne('customer', [
      { field: 'id', value: customerId },
    ]);

    if (!customer) {
      throw new SubscriptionError('CUSTOMER_NOT_FOUND', 'Customer not found');
    }

    return customer;
  }

  async function setSubscriptionStatus(
    subscription: Subscription,
    from: SubscriptionStatus[],
    status: SubscriptionStatus,
    extra: Partial<Subscription> = {},
    /** Only if nothing else changed the subscription since it was read. */
    unchangedSince?: Date,
    store: StorageAdapter = db,
  ) {
    return store.update(
      'subscription',
      [
        { field: 'id', value: subscription.id },
        { field: 'status', operator: 'in', value: from },
        ...(unchangedSince
          ? [{ field: 'updatedAt' as const, value: unchangedSince }]
          : []),
      ],
      { status, updatedAt: nextUpdatedAt(subscription), ...extra },
    );
  }

  /**
   * `updatedAt` for a write of `subscription`: strictly after the version
   * that was read, so a compare-and-set on `updatedAt` (renewal, plan change)
   * always notices the write – even within the same millisecond.
   */
  function nextUpdatedAt(subscription: Pick<Subscription, 'updatedAt'>) {
    const date = now();

    return date.getTime() > subscription.updatedAt.getTime()
      ? date
      : new Date(subscription.updatedAt.getTime() + 1);
  }

  /**
   * A change the customer asked for, applied only to the version that was
   * read: a concurrent renewal (or another change) makes it fail with BUSY
   * instead of one of them silently overwriting the other.
   */
  async function updateSubscription(
    subscription: Subscription,
    patch: Partial<Subscription>,
  ) {
    const updated = await db.update(
      'subscription',
      [
        { field: 'id', value: subscription.id },
        { field: 'updatedAt', value: subscription.updatedAt },
      ],
      { ...patch, updatedAt: nextUpdatedAt(subscription) },
    );

    if (!updated) {
      throw new SubscriptionError(
        'BUSY',
        'The subscription changed concurrently, try again',
      );
    }

    return updated;
  }

  // ------------------------------------------------------------- customers

  async function upsertCustomer(params: {
    externalId: string;
    email: string;
    name: string;
    /** Omitted: the stored address stays; `null` removes it. */
    address?: Address | null;
  }): Promise<Customer> {
    const existing = await db.findOne('customer', [
      { field: 'externalId', value: params.externalId },
    ]);
    const date = now();

    if (existing) {
      const updated = await db.update(
        'customer',
        [{ field: 'id', value: existing.id }],
        {
          email: params.email,
          name: params.name,
          address:
            params.address === undefined ? existing.address : params.address,
          updatedAt: date,
        },
      );

      return updated ?? existing;
    }

    try {
      return await db.create('customer', {
        id: generateId(),
        externalId: params.externalId,
        email: params.email,
        name: params.name,
        address: params.address ?? null,
        createdAt: date,
        updatedAt: date,
      });
    } catch (error) {
      // a concurrent first request created the customer (unique externalId)
      const created = await getCustomer(params.externalId);

      if (created) return created;

      throw error;
    }
  }

  async function getCustomer(externalId: string) {
    return db.findOne('customer', [{ field: 'externalId', value: externalId }]);
  }

  /** Customers with this email (as stored, or in lower case). */
  async function findCustomers(params: { email: string; limit?: number }) {
    const email = params.email.trim();

    return db.findMany('customer', {
      where: [
        {
          field: 'email',
          operator: 'in',
          value: [...new Set([email, email.toLowerCase()])],
        },
      ],
      sortBy: { field: 'createdAt', direction: 'desc' },
      limit: params.limit ?? 20,
    });
  }

  // ---------------------------------------------------------- entitlements

  async function getEntitlements(externalId: string): Promise<Entitlements> {
    const customer = await getCustomer(externalId);
    const subscription = customer
      ? await findLiveSubscription(customer.id)
      : null;

    return entitlementsFor(subscription);
  }

  function entitlementsFor(subscription: Subscription | null): Entitlements {
    const entitled =
      subscription && ENTITLED_STATUSES.includes(subscription.status)
        ? subscription
        : null;

    const plan =
      (entitled && plansById.get(entitled.planId)) ??
      getPlan(options.defaultPlanId);

    return {
      planId: plan.id,
      plan,
      subscription: entitled,
      features: plan.features,
      limits: plan.limits,
    };
  }

  async function hasFeature(externalId: string, feature: string) {
    const entitlements = await getEntitlements(externalId);

    return entitlements.features.includes(feature);
  }

  /** `null` = unlimited, `0` when the plan does not define the limit. */
  async function getLimit(externalId: string, key: string) {
    const entitlements = await getEntitlements(externalId);
    const limit = entitlements.limits[key];

    return limit === undefined ? 0 : limit;
  }

  // ------------------------------------------------------------- overview

  async function listInvoices(externalId: string, limit = 50) {
    const customer = await getCustomer(externalId);

    if (!customer) return [];

    return db.findMany('invoice', {
      where: [{ field: 'customerId', value: customer.id }],
      sortBy: { field: 'createdAt', direction: 'desc' },
      limit,
    });
  }

  /** One invoice of the customer (for invoice / receipt pages). */
  async function getInvoice(params: { externalId: string; invoiceId: string }) {
    const customer = await getCustomer(params.externalId);

    if (!customer) return null;

    const invoice = await db.findOne('invoice', [
      { field: 'id', value: params.invoiceId },
      { field: 'customerId', value: customer.id },
    ]);

    return invoice ? { invoice, customer } : null;
  }

  /** A trial is only for the first subscription of a customer. */
  async function hadSubscription(customerId: string) {
    const [previous] = await db.findMany('subscription', {
      where: [
        { field: 'customerId', value: customerId },
        {
          field: 'status',
          operator: 'in',
          value: [...LIVE_STATUSES, 'canceled'],
        },
      ],
      limit: 1,
    });

    return Boolean(previous);
  }

  // ------------------------------------------------------------- coupons

  type Redemption = { coupon: Coupon; promotionCode: PromotionCode | null };

  function couponDiscount(
    coupon: Coupon,
    promotionCodeId: string | null,
  ): SubscriptionDiscount {
    return {
      couponId: coupon.id,
      promotionCodeId,
      name: coupon.name,
      percentOff: coupon.percentOff ?? null,
      amountOff: coupon.amountOff?.amount ?? null,
      currency: coupon.amountOff?.currency ?? null,
      planIds: coupon.planIds ?? null,
      intervals: coupon.intervals ?? null,
      periodsLeft: couponPeriods(coupon),
      currentPeriod: false,
    };
  }

  async function findPromotionCode(code: string) {
    const normalized = normalizeCode(code);

    // without coupons there are no codes – and the adapter may have no
    // table for them (set up before 0.3)
    if (coupons.length === 0 || !PROMOTION_CODE_PATTERN.test(normalized)) {
      return null;
    }

    return db.findOne('promotionCode', [{ field: 'code', value: normalized }]);
  }

  /**
   * The coupon a customer may redeem for this plan: from a code they typed,
   * or one the app applies. Throws why not. Unknown, deactivated and other
   * people's codes give the same error, so codes cannot be probed.
   */
  async function resolveRedemption(params: {
    promotionCode?: string;
    couponId?: string;
    email: string;
    /** `null`: not a billing customer yet (never subscribed). */
    customerId: string | null;
    planId: string;
    interval: BillingInterval;
    currency: string;
  }): Promise<Redemption | null> {
    if (params.promotionCode !== undefined && params.couponId !== undefined) {
      throw new Error('Pass either promotionCode or couponId, not both');
    }

    let promotionCode: PromotionCode | null = null;
    let coupon: Coupon | undefined;

    if (params.promotionCode !== undefined) {
      promotionCode = await findPromotionCode(params.promotionCode);
      coupon = promotionCode
        ? couponsById.get(promotionCode.couponId)
        : undefined;

      if (
        !promotionCode ||
        !coupon ||
        !promotionCode.active ||
        (promotionCode.email !== null &&
          promotionCode.email !== params.email.trim().toLowerCase())
      ) {
        throw new SubscriptionError(
          'PROMOTION_CODE_INVALID',
          'This code is not valid',
        );
      }

      if (
        (promotionCode.expiresAt !== null &&
          promotionCode.expiresAt.getTime() <= now().getTime()) ||
        (promotionCode.maxRedemptions !== null &&
          promotionCode.timesRedeemed >= promotionCode.maxRedemptions)
      ) {
        throw new SubscriptionError(
          'PROMOTION_CODE_EXPIRED',
          'This code has expired',
        );
      }
    } else if (params.couponId !== undefined) {
      coupon = couponsById.get(params.couponId);

      if (!coupon) {
        throw new SubscriptionError(
          'COUPON_NOT_FOUND',
          `Unknown coupon "${params.couponId}"`,
        );
      }
    } else {
      return null;
    }

    const applies = discountAppliesTo(
      couponDiscount(coupon, null),
      params.planId,
      params.interval,
      params.currency,
    );

    if (
      !applies ||
      (coupon.firstSubscriptionOnly &&
        params.customerId !== null &&
        (await hadSubscription(params.customerId)))
    ) {
      throw new SubscriptionError(
        'PROMOTION_CODE_NOT_APPLICABLE',
        'This code is not valid for this plan',
      );
    }

    return { coupon, promotionCode };
  }

  /**
   * Counts a redemption of a promotion code: when its subscription goes
   * live. `enforceLimit` refuses it once `maxRedemptions` is reached (a
   * checkout that is already paid is always counted).
   */
  async function countRedemption(
    store: StorageAdapter,
    promotionCodeId: string,
    enforceLimit: boolean,
  ) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = await store.findOne('promotionCode', [
        { field: 'id', value: promotionCodeId },
      ]);

      if (!code) return;

      if (
        enforceLimit &&
        code.maxRedemptions !== null &&
        code.timesRedeemed >= code.maxRedemptions
      ) {
        throw new SubscriptionError(
          'PROMOTION_CODE_EXPIRED',
          'This code has expired',
        );
      }

      const counted = await store.update(
        'promotionCode',
        [
          { field: 'id', value: code.id },
          { field: 'timesRedeemed', value: code.timesRedeemed },
        ],
        { timesRedeemed: code.timesRedeemed + 1, updatedAt: now() },
      );

      if (counted) return;
    }

    throw new SubscriptionError(
      'BUSY',
      'The code is being redeemed concurrently, try again',
    );
  }

  /**
   * A code that redeems `couponId` (e.g. a personal code for one email
   * address). Without `code` one is generated (8 characters, no 0/O/1/I).
   */
  async function createPromotionCode(params: {
    couponId: string;
    code?: string;
    /** Only this customer email may redeem it. */
    email?: string | null;
    maxRedemptions?: number | null;
    expiresAt?: Date | null;
  }): Promise<PromotionCode> {
    if (!couponsById.has(params.couponId)) {
      throw new SubscriptionError(
        'COUPON_NOT_FOUND',
        `Unknown coupon "${params.couponId}"`,
      );
    }

    const maxRedemptions = params.maxRedemptions ?? null;

    if (
      maxRedemptions !== null &&
      !(Number.isInteger(maxRedemptions) && maxRedemptions >= 1)
    ) {
      throw new Error('maxRedemptions is a positive integer or null');
    }

    const wanted =
      params.code === undefined ? null : normalizeCode(params.code);

    if (wanted !== null && !PROMOTION_CODE_PATTERN.test(wanted)) {
      throw new SubscriptionError(
        'PROMOTION_CODE_INVALID',
        'A code has 3 to 40 letters, digits, - or _',
      );
    }

    const email = params.email ? params.email.trim().toLowerCase() : null;

    // a generated code may collide with an existing one: try a few
    for (let attempt = 0; attempt < (wanted ? 1 : 5); attempt += 1) {
      const code = wanted ?? randomCode();

      if (await findPromotionCode(code)) {
        if (wanted) break;
        continue;
      }

      const date = now();

      try {
        return await db.create('promotionCode', {
          id: generateId(),
          code,
          couponId: params.couponId,
          email,
          maxRedemptions,
          timesRedeemed: 0,
          expiresAt: params.expiresAt ?? null,
          active: true,
          createdAt: date,
          updatedAt: date,
        });
      } catch (error) {
        // created concurrently (unique code)
        if (!(await findPromotionCode(code))) throw error;
        if (wanted) break;
      }
    }

    throw new SubscriptionError(
      'PROMOTION_CODE_EXISTS',
      'This code exists already',
    );
  }

  async function getPromotionCode(code: string) {
    return findPromotionCode(code);
  }

  async function listPromotionCodes(
    params: {
      couponId?: string;
      email?: string;
      limit?: number;
    } = {},
  ) {
    if (coupons.length === 0) return [];

    return db.findMany('promotionCode', {
      where: [
        ...(params.couponId !== undefined
          ? [{ field: 'couponId' as const, value: params.couponId }]
          : []),
        ...(params.email !== undefined
          ? [
              {
                field: 'email' as const,
                value: params.email.trim().toLowerCase(),
              },
            ]
          : []),
      ],
      sortBy: { field: 'createdAt', direction: 'desc' },
      limit: params.limit ?? 50,
    });
  }

  /** Not redeemable any more; subscriptions that use it keep their discount. */
  async function deactivatePromotionCode(params: { code: string }) {
    const code = await findPromotionCode(params.code);

    if (!code) {
      throw new SubscriptionError(
        'PROMOTION_CODE_INVALID',
        'This code is not valid',
      );
    }

    return (
      (await db.update('promotionCode', [{ field: 'id', value: code.id }], {
        active: false,
        updatedAt: now(),
      })) ?? code
    );
  }

  /**
   * What a code gives on a plan, checked like `subscribe` would – for the
   * checkout page before the customer subscribes.
   */
  async function previewPromotionCode(params: {
    /** The customer, when known (first-subscription coupons, email binding). */
    externalId?: string;
    /** Email the code must be for; defaults to the customer's. */
    email?: string;
    code: string;
    planId: string;
    interval: BillingInterval;
  }): Promise<PromotionPreview> {
    const { plan, price } = requirePrice(params.planId, params.interval);
    const customer =
      params.externalId !== undefined
        ? await getCustomer(params.externalId)
        : null;
    const redemption = await resolveRedemption({
      promotionCode: params.code,
      email: params.email ?? customer?.email ?? '',
      customerId: customer?.id ?? null,
      planId: plan.id,
      interval: params.interval,
      currency: price.currency,
    });

    // `resolveRedemption` returns a coupon for every code it accepts
    const { coupon, promotionCode } = redemption!;
    const off = discountOff(couponDiscount(coupon, null), price.amount);
    const trial =
      Boolean(plan.trialDays) &&
      !(customer && (await hadSubscription(customer.id)));

    return {
      code: promotionCode?.code ?? normalizeCode(params.code),
      coupon,
      price,
      discountAmount: off,
      discountedAmount: price.amount - off,
      periods: couponPeriods(coupon),
      trial,
    };
  }

  async function getOverview(externalId: string) {
    const customer = await getCustomer(externalId);
    const subscription = customer
      ? await findLiveSubscription(customer.id)
      : null;

    const [paymentMethod, invoices, had] = customer
      ? await Promise.all([
          db.findOne('paymentMethod', [
            { field: 'customerId', value: customer.id },
            { field: 'status', value: 'active' },
          ]),
          db.findMany('invoice', {
            where: [{ field: 'customerId', value: customer.id }],
            sortBy: { field: 'createdAt', direction: 'desc' },
            limit: 50,
          }),
          hadSubscription(customer.id),
        ])
      : ([null, [], false] as [PaymentMethod | null, Invoice[], boolean]);

    return {
      customer,
      subscription,
      paymentMethod,
      entitlements: entitlementsFor(subscription),
      invoices,
      /** The next subscription starts with the plan's trial. */
      trialEligible: !had,
      scheduledPlan: subscription?.scheduledPlanId
        ? (plansById.get(subscription.scheduledPlanId) ?? null)
        : null,
    };
  }

  // -------------------------------------------------------------- checkout

  async function createCheckout(params: {
    customer: Customer;
    purpose: Checkout['purpose'];
    subscriptionId: string;
    invoice: Invoice | null;
    currency: string;
    purposeText: string;
    urls: RedirectUrls;
  }) {
    const date = now();
    const checkout = await db.create('checkout', {
      id: generateId(),
      customerId: params.customer.id,
      purpose: params.purpose,
      status: 'open',
      subscriptionId: params.subscriptionId,
      invoiceId: params.invoice?.id ?? null,
      providerReference: null,
      url: '',
      expiresAt: addHours(date, checkoutHours),
      createdAt: date,
      updatedAt: date,
    });

    try {
      const hosted = await provider.createHostedPayment({
        mode: params.invoice ? 'charge_and_save' : 'save',
        referenceId: `${CHECKOUT_PREFIX}${checkout.id}`,
        amount: params.invoice?.total ?? verificationAmount,
        currency: params.currency,
        purpose: params.purposeText,
        customer: { email: params.customer.email, name: params.customer.name },
        successUrl: params.urls.successUrl,
        cancelUrl: params.urls.cancelUrl,
        failedUrl: params.urls.failedUrl ?? params.urls.cancelUrl,
        expiresInMinutes: Math.ceil(checkoutHours * 60),
      });

      await db.update('checkout', [{ field: 'id', value: checkout.id }], {
        url: hosted.url,
        providerReference: hosted.reference,
        updatedAt: now(),
      });

      return { url: hosted.url, checkoutId: checkout.id };
    } catch (error) {
      await db.update('checkout', [{ field: 'id', value: checkout.id }], {
        status: 'failed',
        updatedAt: now(),
      });

      throw error;
    }
  }

  /**
   * Takes a payment page that must not be paid any more offline (best
   * effort: a payment that arrives anyway is handled by the webhook).
   */
  async function closePaymentPage(reference: string | null | undefined) {
    if (!reference || !provider.cancelHostedPayment) return;

    try {
      await provider.cancelHostedPayment(reference);
    } catch (error) {
      logger.error(
        { error, reference },
        'subscriptions: payment page could not be closed',
      );
    }
  }

  /**
   * incomplete / incomplete_expired → canceled: unlike an expired checkout, a
   * late payment of a canceled one is never activated (it is logged for a
   * refund).
   */
  async function closeUnfinishedSubscriptions(customerId: string) {
    const unfinished: SubscriptionStatus[] = [
      'incomplete',
      'incomplete_expired',
    ];
    const subscriptions = await db.findMany('subscription', {
      where: [
        { field: 'customerId', value: customerId },
        { field: 'status', operator: 'in', value: unfinished },
      ],
    });

    for (const subscription of subscriptions) {
      await endUnfinished(subscription, unfinished, 'canceled', {
        endedAt: subscription.endedAt ?? now(),
        canceledAt: now(),
      });
    }
  }

  async function expireIncompleteSubscriptions(customerId: string) {
    const incomplete = await db.findMany('subscription', {
      where: [
        { field: 'customerId', value: customerId },
        { field: 'status', value: 'incomplete' },
      ],
    });

    for (const subscription of incomplete) {
      await expireIncomplete(subscription);
    }
  }

  async function expireIncomplete(subscription: Subscription) {
    await endUnfinished(subscription, ['incomplete'], 'incomplete_expired', {
      endedAt: now(),
    });
  }

  /** Ends a subscription that never started: voids its first invoice and closes its checkouts. */
  async function endUnfinished(
    subscription: Subscription,
    from: SubscriptionStatus[],
    status: 'incomplete_expired' | 'canceled',
    extra: Partial<Subscription>,
  ) {
    const ended = await setSubscriptionStatus(
      subscription,
      from,
      status,
      extra,
    );

    if (!ended) return;

    await db.update(
      'invoice',
      [
        { field: 'subscriptionId', value: subscription.id },
        { field: 'status', value: 'open' },
      ],
      { status: 'void', nextAttemptAt: null, updatedAt: now() },
    );

    // a free first invoice (100 % coupon) was settled on creation – the
    // subscription never started, so nothing was served
    await db.update(
      'invoice',
      [
        { field: 'subscriptionId', value: subscription.id },
        { field: 'reason', value: 'subscription_create' },
        { field: 'status', value: 'paid' },
        { field: 'total', value: 0 },
      ],
      { status: 'void', paidAt: null, updatedAt: now() },
    );

    // pages that are still payable (the others expired by themselves)
    const payable = await db.findMany('checkout', {
      where: [
        { field: 'subscriptionId', value: subscription.id },
        { field: 'status', operator: 'in', value: ['open', 'failed'] },
        { field: 'expiresAt', operator: 'gt', value: now() },
      ],
    });

    await db.update(
      'checkout',
      [
        { field: 'subscriptionId', value: subscription.id },
        { field: 'status', operator: 'in', value: ['open', 'failed'] },
      ],
      { status: 'expired', updatedAt: now() },
    );

    for (const checkout of payable) {
      await closePaymentPage(checkout.providerReference);
    }
  }

  /**
   * Starts a subscription.
   * - `charge_automatically`: returns a redirect to the provider's payment
   *   page; the first invoice is paid and the payment method tokenized there.
   *   The subscription becomes active through the webhook.
   * - `send_invoice`: active immediately, the first invoice is open.
   */
  async function subscribe(params: {
    externalId: string;
    planId: string;
    interval: BillingInterval;
    collectionMethod: CollectionMethod;
    urls: RedirectUrls;
    /** A code the customer typed (see `createPromotionCode`). */
    promotionCode?: string;
    /** A coupon the app applies itself – never customer input. */
    couponId?: string;
    /** Units (seats) billed per period, default 1 – set by the app. */
    quantity?: number;
  }): Promise<SubscribeResult> {
    const quantity = checkQuantity(params.quantity ?? 1);
    const customer = await requireCustomer(params.externalId);
    const { plan, price } = requirePrice(params.planId, params.interval);

    if (await findLiveSubscription(customer.id)) {
      throw new SubscriptionError(
        'SUBSCRIPTION_EXISTS',
        'The customer already has a subscription – change the plan instead',
      );
    }

    // what an ended subscription still owes is paid first: by invoice a new
    // subscription is active at once, so canceling an unpaid one and
    // subscribing again would otherwise unlock a paid plan for free
    if (await findOverdueInvoice(customer.id)) {
      throw new SubscriptionError(
        'OVERDUE_INVOICE',
        'An invoice of the customer is overdue – it has to be paid first',
      );
    }

    const redemption = await resolveRedemption({
      promotionCode: params.promotionCode,
      couponId: params.couponId,
      email: customer.email,
      customerId: customer.id,
      planId: plan.id,
      interval: params.interval,
      currency: price.currency,
    });

    await expireIncompleteSubscriptions(customer.id);

    const previous = await hadSubscription(customer.id);

    const date = now();
    const trialEnd =
      !previous && plan.trialDays ? addDays(date, plan.trialDays) : null;
    const periodEnd = trialEnd ?? addIntervals(date, params.interval, 1);
    const isInvoice = params.collectionMethod === 'send_invoice';

    const redeemed = redemption
      ? couponDiscount(redemption.coupon, redemption.promotionCode?.id ?? null)
      : null;
    // a trial is not invoiced: the discount starts with the first paid period
    const first = trialEnd
      ? null
      : periodInvoiceLines(
          redeemed,
          plan,
          params.interval,
          price,
          date,
          periodEnd,
          quantity,
        );

    const status: SubscriptionStatus = !isInvoice
      ? 'incomplete'
      : trialEnd
        ? 'trialing'
        : 'active';

    const reserved = trialEnd ? undefined : await reserveInvoice();

    const { subscription, invoice } = await withTransaction(async (tx) => {
      // writing the customer row serializes concurrent subscribes of the same
      // customer (row lock until commit); the re-check then sees the winner
      await tx.update('customer', [{ field: 'id', value: customer.id }], {
        updatedAt: date,
      });

      if (await findLiveSubscription(customer.id, tx)) {
        throw new SubscriptionError(
          'SUBSCRIPTION_EXISTS',
          'The customer already has a subscription – change the plan instead',
        );
      }

      // by invoice the subscription is live at once: the code is redeemed
      // now (a card checkout redeems it when it is paid)
      if (isInvoice && redemption?.promotionCode) {
        await countRedemption(tx, redemption.promotionCode.id, true);
      }

      const subscription = await tx.create('subscription', {
        id: generateId(),
        customerId: customer.id,
        planId: plan.id,
        interval: params.interval,
        status,
        collectionMethod: params.collectionMethod,
        currency: price.currency,
        unitAmount: price.amount,
        quantity,
        paymentMethodId: null,
        // paid periods start at the trial end, else now
        billingAnchor: trialEnd ?? date,
        currentPeriodStart: date,
        currentPeriodEnd: periodEnd,
        trialEnd,
        trialReminderAt: null,
        cancelAtPeriodEnd: false,
        canceledAt: null,
        endedAt: null,
        lockedAt: null,
        scheduledPlanId: null,
        scheduledInterval: null,
        scheduledQuantity: null,
        pauseAt: null,
        pausedAt: null,
        resumesAt: null,
        discount: first ? first.discount : redeemed,
        createdAt: date,
        updatedAt: date,
      });

      const invoice = !first
        ? null
        : await createInvoice(
            tx,
            {
              customerId: customer.id,
              subscriptionId: subscription.id,
              reason: 'subscription_create',
              collectionMethod: params.collectionMethod,
              currency: price.currency,
              lines: first.lines,
              periodStart: date,
              periodEnd,
              billingKey: `${subscription.id}:create`,
              schedule: isInvoice,
            },
            reserved,
          );

      return { subscription, invoice };
    });

    if (isInvoice) {
      await emit([
        { type: 'subscription.activated', subscription },
        ...(invoice ? invoiceCreatedEvents(invoice, customer) : []),
      ]);

      return { type: 'subscribed', subscription, invoice };
    }

    try {
      const checkout = await createCheckout({
        customer,
        purpose: 'subscribe',
        subscriptionId: subscription.id,
        // a free first period (100 % coupon) only saves the payment method
        invoice: invoice?.status === 'open' ? invoice : null,
        currency: price.currency,
        purposeText: invoice
          ? invoicePurpose(invoice)
          : formatLine({
              kind: 'subscription',
              plan,
              interval: params.interval,
              quantity,
            }),
        urls: params.urls,
      });

      return { type: 'redirect', ...checkout };
    } catch (error) {
      await expireIncomplete(subscription);
      throw error;
    }
  }

  /**
   * Tokenizes a new payment method (and switches the subscription to
   * automatic charging). An outstanding invoice is paid in the same step.
   */
  async function updatePaymentMethod(params: {
    externalId: string;
    urls: RedirectUrls;
  }) {
    const { customer, subscription } = await requireLiveSubscription(
      params.externalId,
    );

    // an invoice whose charge is still being processed is not paid again
    const unpaid = await db.findMany('invoice', {
      where: [
        { field: 'subscriptionId', value: subscription.id },
        { field: 'status', value: 'open' },
        { field: 'dueAt', operator: 'lte', value: now() },
        { field: 'providerTransactionId', value: null },
      ],
      sortBy: { field: 'dueAt', direction: 'asc' },
    });
    const outstanding = unpaid.find((invoice) => !isBeingCharged(invoice));

    // the plan may not be configured any more: the card can still be changed
    const plan: Plan = plansById.get(subscription.planId) ?? {
      id: subscription.planId,
      name: subscription.planId,
      features: [],
      limits: {},
      prices: {},
    };

    // the checkout pays this invoice – no automatic retry meanwhile. Only
    // once per invoice: abandoned checkouts must not postpone dunning forever
    const pausedBefore = outstanding
      ? await db.findOne('checkout', [
          { field: 'invoiceId', value: outstanding.id },
        ])
      : null;

    if (
      outstanding?.collectionMethod === 'charge_automatically' &&
      outstanding.nextAttemptAt !== null &&
      !pausedBefore
    ) {
      await postponeCharge(outstanding);
    }

    return createCheckout({
      customer,
      purpose: 'payment_method',
      subscriptionId: subscription.id,
      invoice: outstanding ?? null,
      currency: subscription.currency,
      purposeText: outstanding
        ? invoicePurpose(outstanding)
        : formatLine({
            kind: 'subscription',
            plan,
            interval: subscription.interval,
            quantity: quantityOf(subscription),
          }),
      urls: params.urls,
    });
  }

  /**
   * No automatic charge while the customer pays the invoice on a payment
   * page. Fails with BUSY when a charge claimed the invoice since it was read.
   */
  async function postponeCharge(invoice: Invoice) {
    const postponed = await db.update(
      'invoice',
      [
        { field: 'id', value: invoice.id },
        { field: 'status', value: invoice.status },
        { field: 'attemptCount', value: invoice.attemptCount },
        { field: 'nextAttemptAt', value: invoice.nextAttemptAt },
        { field: 'providerTransactionId', value: null },
      ],
      { nextAttemptAt: addHours(now(), checkoutHours), updatedAt: now() },
    );

    if (!postponed) {
      throw new SubscriptionError(
        'BUSY',
        'A payment of this invoice is still being processed',
      );
    }
  }

  /** Online payment of an open invoice (one-off, nothing is tokenized). */
  async function payInvoice(params: {
    externalId: string;
    invoiceId: string;
    urls: RedirectUrls;
  }) {
    const customer = await requireCustomer(params.externalId);
    const invoice = await db.findOne('invoice', [
      { field: 'id', value: params.invoiceId },
      { field: 'customerId', value: customer.id },
    ]);

    // a written off invoice can still be paid (it blocks a new subscription)
    if (
      !invoice ||
      (invoice.status !== 'open' && invoice.status !== 'uncollectible')
    ) {
      throw new SubscriptionError('INVOICE_NOT_FOUND', 'No open invoice found');
    }

    const subscription = invoice.subscriptionId
      ? await db.findOne('subscription', [
          { field: 'id', value: invoice.subscriptionId },
        ])
      : null;

    // the first invoice of an unfinished checkout is paid by that checkout
    // (paying it here would not activate the subscription)
    if (
      subscription?.status === 'incomplete' ||
      subscription?.status === 'incomplete_expired'
    ) {
      throw new SubscriptionError(
        'INVALID_STATE',
        'Complete the checkout of this subscription instead',
      );
    }

    const automatic = invoice.collectionMethod === 'charge_automatically';

    // a charge of the saved payment method is running or being processed
    if (invoice.providerTransactionId || isBeingCharged(invoice)) {
      throw new SubscriptionError(
        'BUSY',
        'A payment of this invoice is still being processed',
      );
    }

    if (invoice.paymentUrl) {
      return { url: invoice.paymentUrl };
    }

    // the link pays this invoice – no automatic charge meanwhile. Only when
    // the link is created: reopening it must not postpone dunning forever
    if (automatic && invoice.nextAttemptAt !== null) {
      await postponeCharge(invoice);
    }

    const hosted = await provider.createHostedPayment({
      mode: 'charge',
      referenceId: `${INVOICE_PREFIX}${invoice.id}_link`,
      amount: invoice.total,
      currency: invoice.currency,
      purpose: invoicePurpose(invoice),
      customer: { email: customer.email, name: customer.name },
      successUrl: params.urls.successUrl,
      cancelUrl: params.urls.cancelUrl,
      failedUrl: params.urls.failedUrl ?? params.urls.cancelUrl,
    });

    const saved = await db.update(
      'invoice',
      [
        { field: 'id', value: invoice.id },
        { field: 'status', value: invoice.status },
        { field: 'total', value: invoice.total },
      ],
      {
        paymentUrl: hosted.url,
        paymentReference: hosted.reference,
        updatedAt: now(),
      },
    );

    // paid, voided or raised by a reminder fee meanwhile
    if (!saved) {
      await closePaymentPage(hosted.reference);

      throw new SubscriptionError(
        'BUSY',
        'The invoice changed concurrently, try again',
      );
    }

    return { url: hosted.url };
  }

  // ------------------------------------------------------------ plan change

  /**
   * Upgrades apply immediately and the prorated difference is charged
   * (automatic) or invoiced. Downgrades and switches to a cheaper / monthly
   * interval apply at the end of the current period.
   */
  async function changePlan(params: {
    externalId: string;
    planId: string;
    interval: BillingInterval;
    /** Units (seats) from now on; default: as now. Set by the app. */
    quantity?: number;
  }): Promise<ChangePlanResult> {
    const { customer, subscription } = await requireLiveSubscription(
      params.externalId,
    );
    const date = now();
    const oldQuantity = quantityOf(subscription);
    const quantity =
      params.quantity === undefined
        ? oldQuantity
        : checkQuantity(params.quantity);

    const basePatch: Partial<Subscription> = {
      cancelAtPeriodEnd: false,
      canceledAt: null,
      scheduledPlanId: null,
      scheduledInterval: null,
      scheduledQuantity: null,
      updatedAt: date,
    };

    // the current plan: withdraws a scheduled change or cancellation (also
    // while overdue, and when the plan is not sold any more)
    if (
      subscription.planId === params.planId &&
      subscription.interval === params.interval &&
      quantity === oldQuantity
    ) {
      const updated = await updateSubscription(subscription, basePatch);

      // `unchanged` is about the plan: what was withdrawn is a change
      if (
        subscription.cancelAtPeriodEnd ||
        subscription.scheduledPlanId !== null ||
        (subscription.scheduledQuantity ?? null) !== null
      ) {
        await emit([{ type: 'subscription.updated', subscription: updated }]);
      }

      return { type: 'unchanged', subscription: updated };
    }

    const { plan, price } = requirePrice(
      params.planId,
      params.interval,
      subscription,
    );

    if (
      subscription.status === 'past_due' ||
      subscription.status === 'unpaid'
    ) {
      throw new SubscriptionError(
        'INVALID_STATE',
        'Settle the open invoice before changing the plan',
      );
    }

    if (subscription.status === 'paused') {
      throw new SubscriptionError(
        'INVALID_STATE',
        'Resume the subscription before changing the plan',
      );
    }

    if (subscription.status === 'trialing') {
      const updated = await updateSubscription(subscription, {
        ...basePatch,
        planId: plan.id,
        interval: params.interval,
        unitAmount: price.amount,
        quantity,
        currency: price.currency,
        // a reminder already sent named the old amount: the next run sends
        // one with the new amount
        trialReminderAt: null,
      });

      await emit([{ type: 'subscription.updated', subscription: updated }]);

      return { type: 'changed', subscription: updated, invoice: null };
    }

    // the period is over and the cron has not renewed it yet: an upgrade now
    // would race the renewal (and its charge)
    if (subscription.currentPeriodEnd.getTime() <= date.getTime()) {
      throw new SubscriptionError(
        'BUSY',
        'The subscription is being renewed, try again in a few minutes',
      );
    }

    // the same plan keeps the price it was bought at (more seats of it)
    const samePrice =
      subscription.planId === plan.id &&
      subscription.interval === params.interval;
    const unitAmount = samePrice ? subscription.unitAmount : price.amount;
    const newPrice: PlanPrice = samePrice
      ? { ...price, amount: unitAmount, currency: subscription.currency }
      : price;
    const isUpgrade =
      yearlyValue(unitAmount * quantity, params.interval) >
      yearlyValue(periodAmount(subscription), subscription.interval);
    const toShorterInterval =
      subscription.interval === 'year' && params.interval === 'month';

    if (!isUpgrade || toShorterInterval) {
      const updated = await updateSubscription(subscription, {
        ...basePatch,
        scheduledPlanId: plan.id,
        scheduledInterval: params.interval,
        scheduledQuantity: quantity === oldQuantity ? null : quantity,
      });

      await emit([{ type: 'subscription.updated', subscription: updated }]);

      return {
        type: 'scheduled',
        subscription: updated,
        effectiveAt: subscription.currentPeriodEnd,
      };
    }

    const currentPlan = plansById.get(subscription.planId) ?? plan;
    const fraction = remainingFraction(
      subscription.currentPeriodStart,
      subscription.currentPeriodEnd,
      date,
    );
    const discount = subscription.discount ?? null;
    // the credit gives back what the rest of the period was paid at: with
    // the discount when the period was invoiced with it
    const paidOff = discount?.currentPeriod
      ? discountOff(discount, periodAmount(subscription))
      : 0;
    const credit = Math.round(
      (periodAmount(subscription) - paidOff) * fraction,
    );
    const intervalChanged = subscription.interval !== params.interval;

    const periodStart = intervalChanged
      ? date
      : subscription.currentPeriodStart;
    const periodEnd = intervalChanged
      ? addIntervals(date, params.interval, 1)
      : subscription.currentPeriodEnd;

    const lines: InvoiceLine[] = [
      {
        description: formatLine({
          kind: 'unused_time',
          plan: currentPlan,
          interval: subscription.interval,
          quantity: oldQuantity,
        }),
        amount: -credit,
        planId: currentPlan.id,
        interval: subscription.interval,
        periodStart: date.toISOString(),
        periodEnd: subscription.currentPeriodEnd.toISOString(),
      },
    ];
    let nextDiscount: SubscriptionDiscount | null;

    if (intervalChanged) {
      // a new period starts now: invoiced (and discounted) like a renewal,
      // with the usage of the period cut short
      const period = periodInvoiceLines(
        discount,
        plan,
        params.interval,
        newPrice,
        periodStart,
        periodEnd,
        quantity,
      );

      lines.push(...period.lines);
      lines.push(
        ...(await usageLines({
          customer,
          subscription,
          plan: plansById.get(subscription.planId) ?? null,
          periodStart: subscription.currentPeriodStart,
          periodEnd: date,
          reason: 'plan_change',
        })),
      );
      nextDiscount = period.discount;
    } else {
      lines.push({
        description: formatLine({
          kind: 'remaining_time',
          plan,
          interval: params.interval,
          quantity,
        }),
        amount: Math.round(unitAmount * quantity * fraction),
        planId: plan.id,
        interval: params.interval,
        periodStart: date.toISOString(),
        periodEnd: periodEnd.toISOString(),
      });

      // the same period: discounted if it was, and if the coupon is for the
      // new plan
      const applies =
        discount !== null &&
        discount.currentPeriod &&
        discountAppliesTo(discount, plan.id, params.interval, price.currency);
      const off =
        applies && discount
          ? Math.round(discountOff(discount, unitAmount * quantity) * fraction)
          : 0;

      if (off > 0 && discount) {
        lines.push(
          discountLine(discount, plan, params.interval, off, date, periodEnd),
        );
      }

      nextDiscount = discount && { ...discount, currentPeriod: applies };
    }

    const changePatch: Partial<Subscription> = {
      ...basePatch,
      planId: plan.id,
      interval: params.interval,
      unitAmount,
      quantity,
      currency: newPrice.currency,
      discount: nextDiscount,
      ...(intervalChanged
        ? {
            billingAnchor: date,
            currentPeriodStart: periodStart,
            currentPeriodEnd: periodEnd,
            ...movedPause(subscription, periodEnd),
          }
        : {}),
    };

    const lineSum = lines.reduce((sum, line) => sum + line.amount, 0);
    const charge =
      lineSum > 0 && subscription.collectionMethod === 'charge_automatically';

    const paymentMethod =
      charge && subscription.paymentMethodId
        ? await db.findOne('paymentMethod', [
            { field: 'id', value: subscription.paymentMethodId },
            { field: 'status', value: 'active' },
          ])
        : null;

    if (charge && !paymentMethod) {
      throw new SubscriptionError(
        'PAYMENT_METHOD_REQUIRED',
        'Add a payment method before upgrading',
      );
    }

    const invoiceParams = {
      customerId: customer.id,
      subscriptionId: subscription.id,
      reason: 'subscription_update' as const,
      collectionMethod: subscription.collectionMethod,
      currency: price.currency,
      lines,
      periodStart,
      periodEnd,
    };

    // claim the subscription before any money moves, in one transaction with
    // the invoice of the charge: a concurrent change (double click, second
    // tab, renewal) waits for the commit and then either loses the
    // compare-and-set or finds the charge in progress – instead of being
    // charged / invoiced a second time
    const claimedAt = nextUpdatedAt(subscription);
    // names the claim its invoice belongs to
    const updateKey = (version: Date) =>
      `${subscription.id}:update:${version.toISOString()}`;

    const reserved = charge ? await reserveInvoice() : undefined;

    const upgradeInvoice = await withTransaction(async (tx) => {
      const claimed = await tx.update(
        'subscription',
        [
          { field: 'id', value: subscription.id },
          { field: 'status', value: 'active' },
          { field: 'updatedAt', value: subscription.updatedAt },
        ],
        { updatedAt: claimedAt },
      );

      if (!claimed) {
        throw new SubscriptionError(
          'BUSY',
          'The subscription changed concurrently, try again',
        );
      }

      const [inProgress] = await tx.findMany('invoice', {
        where: [
          { field: 'subscriptionId', value: subscription.id },
          { field: 'status', value: 'open' },
          { field: 'reason', value: 'subscription_update' },
          { field: 'collectionMethod', value: 'charge_automatically' },
          // charged (or being charged) – not one that awaits its due date
          // after a switch from invoice to card
          { field: 'attemptCount', operator: 'gt', value: 0 },
        ],
        limit: 1,
      });

      // the version that was read is the claim of another plan change: its
      // webhook may have marked the invoice paid before the plan changed
      const claimInvoice = await tx.findOne('invoice', [
        { field: 'billingKey', value: updateKey(subscription.updatedAt) },
      ]);
      const notApplied =
        claimInvoice?.status === 'paid' &&
        // after a crash the change must not be blocked forever
        addHours(claimInvoice.createdAt, CHARGE_LEASE_HOURS) > now();

      if (inProgress || notApplied) {
        throw new SubscriptionError(
          'BUSY',
          'The payment of a plan change is still being processed',
        );
      }

      if (!charge) return null;

      const invoice = await createInvoice(
        tx,
        { ...invoiceParams, billingKey: updateKey(claimedAt), schedule: false },
        reserved,
      );

      const leased = await tx.update(
        'invoice',
        [{ field: 'id', value: invoice.id }],
        { attemptCount: 1, nextAttemptAt: addHours(date, CHARGE_LEASE_HOURS) },
      );

      return leased ?? invoice;
    });

    const applyChange = async (store: StorageAdapter = db) => {
      const updated = await store.update(
        'subscription',
        [
          { field: 'id', value: subscription.id },
          { field: 'updatedAt', value: claimedAt },
        ],
        // later than the claim: a change that read the claimed version loses
        {
          ...changePatch,
          updatedAt: nextUpdatedAt({ updatedAt: claimedAt }),
        },
      );

      if (!updated) {
        throw new SubscriptionError(
          'BUSY',
          'The subscription changed concurrently, try again',
        );
      }

      return updated;
    };

    if (lineSum <= 0) {
      const updated = await applyChange();

      await emit([{ type: 'subscription.updated', subscription: updated }]);

      return { type: 'changed', subscription: updated, invoice: null };
    }

    // send_invoice: the difference is invoiced
    if (!upgradeInvoice || !paymentMethod) {
      const invoiceReserved = await reserveInvoice();
      const { updated, invoice } = await withTransaction(async (tx) => {
        const invoice = await createInvoice(
          tx,
          {
            ...invoiceParams,
            billingKey: updateKey(claimedAt),
            schedule: true,
          },
          invoiceReserved,
        );
        const updated = await applyChange(tx);

        return { updated, invoice };
      });

      await emit([
        { type: 'subscription.updated', subscription: updated },
        { type: 'invoice.created', invoice, customer },
      ]);

      return { type: 'changed', subscription: updated, invoice };
    }

    let invoice = upgradeInvoice;
    let result = await safeCharge(paymentMethod, invoice, 1);

    if (result.status === 'failed' || result.status === 'error') {
      // only while it is unpaid: the answer may be lost although the charge
      // went through and its webhook has marked the invoice paid
      const voided = await db.update(
        'invoice',
        [
          { field: 'id', value: invoice.id },
          { field: 'status', value: 'open' },
        ],
        {
          status: 'void',
          nextAttemptAt: null,
          lastError: result.error,
          updatedAt: now(),
        },
      );
      const paid = voided
        ? null
        : await db.findOne('invoice', [
            { field: 'id', value: invoice.id },
            { field: 'status', value: 'paid' },
          ]);

      if (!paid?.providerTransactionId) {
        throw new SubscriptionError(
          result.status === 'error' ? 'PROVIDER_UNAVAILABLE' : 'PAYMENT_FAILED',
          result.error,
        );
      }

      // paid: the customer gets the plan
      invoice = paid;
      result = {
        status: 'succeeded',
        transactionId: paid.providerTransactionId,
      };
    }

    let updated: Subscription;

    try {
      updated = await applyChange();
    } catch (error) {
      // the charge went through but the plan did not change: never charge
      // this invoice again automatically (a late payment of a void invoice
      // is logged for a refund)
      await db.update('invoice', [{ field: 'id', value: invoice.id }], {
        status: 'void',
        nextAttemptAt: null,
        providerTransactionId: result.transactionId,
        lastError: 'Plan change failed after the charge',
        updatedAt: now(),
      });

      const unexpected: PendingSubscriptionEvent[] = [];

      reportUnexpectedPayment(
        { ...invoice, status: 'void' },
        {
          transactionId: result.transactionId,
          amount: invoice.total,
          currency: invoice.currency,
        },
        'void',
        unexpected,
      );
      await emit(unexpected);
      throw error;
    }

    if (result.status === 'pending') {
      await db.update('invoice', [{ field: 'id', value: invoice.id }], {
        providerTransactionId: result.transactionId,
        updatedAt: now(),
      });
    }

    const events: PendingSubscriptionEvent[] = [
      { type: 'subscription.updated', subscription: updated },
    ];

    const finalInvoice =
      result.status === 'succeeded'
        ? await markPaid(invoice, result.transactionId, events, false)
        : invoice;

    await emit(events);

    return { type: 'changed', subscription: updated, invoice: finalInvoice };
  }

  // ---------------------------------------------------------- cancellation

  async function cancel(params: { externalId: string; immediately?: boolean }) {
    if (params.immediately) {
      // e.g. the customer is deleted: a checkout paid later must not
      // activate anything any more
      const customer = await getCustomer(params.externalId);

      if (customer) await closeUnfinishedSubscriptions(customer.id);
    }

    const { subscription } = await requireLiveSubscription(params.externalId);
    const date = now();

    // nothing paid is left of a paused subscription: it ends now
    if (
      params.immediately ||
      subscription.status === 'unpaid' ||
      subscription.status === 'paused'
    ) {
      return endSubscription(subscription);
    }

    const updated = await updateSubscription(subscription, {
      cancelAtPeriodEnd: true,
      canceledAt: date,
      pauseAt: null,
      resumesAt: null,
      scheduledPlanId: null,
      scheduledInterval: null,
      scheduledQuantity: null,
    });

    await emit([
      { type: 'subscription.cancel_scheduled', subscription: updated },
    ]);

    return updated;
  }

  /**
   * Takes back a cancellation or a scheduled pause, or ends a pause now: a
   * paused subscription starts a new period today and is invoiced for it.
   */
  async function resume(params: { externalId: string }) {
    const { subscription } = await requireLiveSubscription(params.externalId);

    if (subscription.status === 'paused') {
      // what the paused subscription still owes is paid first
      if (await findOverdueInvoice(subscription.customerId)) {
        throw new SubscriptionError(
          'OVERDUE_INVOICE',
          'An invoice of the customer is overdue – it has to be paid first',
        );
      }

      const result = await renew(subscription);

      // `canceled`: its plan cannot be bought any more, so it ended
      if (result !== 'renewed' && result !== 'canceled') {
        throw new SubscriptionError(
          'BUSY',
          'The subscription is changing, try again',
        );
      }

      return (await db.findOne('subscription', [
        { field: 'id', value: subscription.id },
      ]))!;
    }

    if (!subscription.cancelAtPeriodEnd && !subscription.pauseAt) {
      return subscription;
    }

    const updated = await updateSubscription(subscription, {
      cancelAtPeriodEnd: false,
      canceledAt: null,
      pauseAt: null,
      resumesAt: null,
    });

    await emit([{ type: 'subscription.updated', subscription: updated }]);

    return updated;
  }

  /**
   * Pauses the subscription at the end of the paid period: no invoices
   * while paused, the plan is locked (default plan's entitlements). It
   * resumes on `resumesAt` (`runDue`) or with `resume()`, with a new period
   * from that day. Only an `active` subscription can pause.
   */
  async function pause(params: {
    externalId: string;
    /** `null` / omitted = until `resume()`. Must be after the period end. */
    resumesAt?: Date | null;
  }) {
    const { subscription } = await requireLiveSubscription(params.externalId);

    if (subscription.status !== 'active') {
      throw new SubscriptionError(
        'INVALID_STATE',
        'Only an active subscription can be paused',
      );
    }

    const resumesAt = params.resumesAt ?? null;

    if (
      resumesAt &&
      (Number.isNaN(resumesAt.getTime()) ||
        resumesAt.getTime() <= subscription.currentPeriodEnd.getTime())
    ) {
      throw new SubscriptionError(
        'INVALID_STATE',
        'resumesAt must be after the end of the current period',
      );
    }

    const updated = await updateSubscription(subscription, {
      pauseAt: subscription.currentPeriodEnd,
      resumesAt,
      cancelAtPeriodEnd: false,
      canceledAt: null,
    });

    await emit([
      { type: 'subscription.pause_scheduled', subscription: updated },
    ]);

    return updated;
  }

  /**
   * A scheduled pause when the paid period gets another end: it starts at
   * the new end, or not at all when it would have resumed before that.
   */
  function movedPause(
    subscription: Subscription,
    periodEnd: Date,
  ): Partial<Subscription> {
    if (!subscription.pauseAt) return {};

    return subscription.resumesAt &&
      subscription.resumesAt.getTime() <= periodEnd.getTime()
      ? { pauseAt: null, resumesAt: null }
      : { pauseAt: periodEnd };
  }

  async function endSubscription(
    subscription: Subscription,
    endedAt: Date = now(),
    end: {
      /** Only if nothing else changed the subscription since it was read. */
      unchangedSince?: Date;
      /** Ended because dunning was exhausted (`finalAction: 'cancel'`). */
      reason?: 'unpaid';
    } = {},
  ) {
    // usage of the last (partial) period: asked before anything changes, so
    // an error leaves the subscription as it was
    const usageEnd = new Date(
      Math.min(endedAt.getTime(), subscription.currentPeriodEnd.getTime()),
    );
    const customer = options.usage
      ? await getCustomerById(subscription.customerId)
      : null;
    const usage =
      customer && usageEnd.getTime() > subscription.currentPeriodStart.getTime()
        ? await usageLines({
            customer,
            subscription,
            plan: plansById.get(subscription.planId) ?? null,
            periodStart: subscription.currentPeriodStart,
            periodEnd: usageEnd,
            reason: 'end',
          })
        : [];
    const reserved = usage.length > 0 ? await reserveInvoice() : undefined;

    // in one transaction: an ended subscription is not looked at again, so
    // its final invoice must not get lost
    const result = await withTransaction(async (tx) => {
      const updated = await setSubscriptionStatus(
        subscription,
        LIVE_STATUSES,
        'canceled',
        {
          endedAt,
          canceledAt: subscription.canceledAt ?? now(),
          cancelAtPeriodEnd: false,
          scheduledPlanId: null,
          scheduledInterval: null,
          scheduledQuantity: null,
        },
        end.unchangedSince,
        tx,
      );

      if (!updated) return null;

      // nothing is owed for periods that will not be served
      await tx.update(
        'invoice',
        [
          { field: 'subscriptionId', value: subscription.id },
          { field: 'status', value: 'open' },
          { field: 'periodStart', operator: 'gte', value: endedAt },
        ],
        { status: 'void', nextAttemptAt: null, updatedAt: now() },
      );

      // stop dunning of the remaining open invoices. They stay open and owed
      // (periods that were served): shown as overdue once past their due
      // date, and `subscribe` refuses a new subscription until they are
      // settled
      await tx.update(
        'invoice',
        [
          { field: 'subscriptionId', value: subscription.id },
          { field: 'status', value: 'open' },
        ],
        { nextAttemptAt: null, updatedAt: now() },
      );

      // the final invoice: charged (or sent) like any other, although the
      // subscription has ended
      const final =
        customer && usage.length > 0
          ? await createInvoice(
              tx,
              {
                customerId: subscription.customerId,
                subscriptionId: subscription.id,
                reason: 'subscription_final',
                collectionMethod: subscription.collectionMethod,
                currency: subscription.currency,
                lines: usage,
                periodStart: subscription.currentPeriodStart,
                periodEnd: usageEnd,
                billingKey: `${subscription.id}:final`,
                schedule: true,
              },
              reserved,
            )
          : null;

      return { updated, final };
    });

    if (!result) return subscription;

    const { updated, final } = result;

    await emit([
      {
        type: 'subscription.canceled',
        subscription: updated,
        ...(end.reason ? { reason: end.reason } : {}),
      },
      ...(final && customer ? invoiceCreatedEvents(final, customer) : []),
    ]);

    return updated;
  }

  /** Switch to invoice payment (switching back goes through `updatePaymentMethod`). */
  async function switchToInvoice(params: { externalId: string }) {
    const { subscription } = await requireLiveSubscription(params.externalId);

    const updated = await updateSubscription(subscription, {
      collectionMethod: 'send_invoice',
    });

    // the open card invoices are paid by invoice from now on (QR-bill, no
    // more card retries). One already in card dunning is due right away and
    // continues with invoice dunning; the others get the payment term.
    const open = await db.findMany('invoice', {
      where: [
        { field: 'subscriptionId', value: subscription.id },
        { field: 'status', value: 'open' },
        { field: 'collectionMethod', value: 'charge_automatically' },
        // a charge still being processed settles itself
        { field: 'providerTransactionId', value: null },
      ],
    });

    for (const invoice of open) {
      // being charged right now: its result moves it to the QR-bill if the
      // charge does not go through (`recordChargeFailure`, `collect`)
      if (isBeingCharged(invoice)) continue;

      await moveToInvoice(invoice);
    }

    await emit([{ type: 'subscription.updated', subscription: updated }]);

    return updated;
  }

  /**
   * Claimed by `chargeInvoice` (or an upgrade) and the charge has not
   * returned yet: the claim counts the attempt, clears `lastError` and takes
   * a lease; every result of the charge sets `lastError` or a transaction id
   * – or marks the invoice paid.
   */
  function isBeingCharged(invoice: Invoice) {
    return (
      invoice.collectionMethod === 'charge_automatically' &&
      invoice.attemptCount > 0 &&
      invoice.providerTransactionId === null &&
      invoice.lastError === null &&
      invoice.nextAttemptAt !== null &&
      invoice.nextAttemptAt.getTime() > now().getTime()
    );
  }

  /**
   * Owed by the customer now: open and past its due date (by invoice), or a
   * charge of it failed (card) – a charge still being processed is not.
   */
  function isOverdue(invoice: Invoice) {
    if (invoice.status !== 'open') return false;

    return invoice.collectionMethod === 'send_invoice'
      ? invoice.dueAt.getTime() <= now().getTime()
      : invoice.attemptCount > 0 && invoice.providerTransactionId === null;
  }

  /**
   * An overdue or written off invoice of the customer – also of an ended
   * subscription, whose dunning stopped with it.
   */
  async function findOverdueInvoice(customerId: string) {
    const unsettled = await db.findMany('invoice', {
      where: [
        { field: 'customerId', value: customerId },
        { field: 'status', operator: 'in', value: ['open', 'uncollectible'] },
      ],
    });

    return (
      unsettled.find(
        (invoice) => invoice.status === 'uncollectible' || isOverdue(invoice),
      ) ?? null
    );
  }

  /**
   * A card invoice of a subscription that pays by invoice now: QR-bill
   * instead of card retries. One already in card dunning is due right away
   * (invoice dunning continues), the others get the payment term.
   */
  async function moveToInvoice(invoice: Invoice) {
    const dueAt =
      invoice.attemptCount > 0 ? now() : endOfZurichDay(now(), dueDays);

    const moved = await db.update(
      'invoice',
      [
        { field: 'id', value: invoice.id },
        { field: 'status', value: 'open' },
        { field: 'collectionMethod', value: 'charge_automatically' },
        { field: 'attemptCount', value: invoice.attemptCount },
        { field: 'providerTransactionId', value: null },
      ],
      {
        collectionMethod: 'send_invoice',
        attemptCount: 0,
        dueAt,
        nextAttemptAt: dueAt,
        updatedAt: now(),
      },
    );

    // with a payment term the customer needs the invoice now (one due right
    // away gets its reminder from the next dunning step)
    if (moved && invoice.attemptCount === 0) {
      await emit([{ type: 'invoice.created', invoice: moved }]);
    }

    return moved;
  }

  // ------------------------------------------------------------- payments

  async function safeCharge(
    paymentMethod: PaymentMethod,
    invoice: Invoice,
    attempt: number,
  ) {
    try {
      return await provider.chargeToken({
        token: paymentMethod.token,
        amount: invoice.total,
        currency: invoice.currency,
        referenceId: `${INVOICE_PREFIX}${invoice.id}_${attempt}`,
        purpose: invoicePurpose(invoice),
      });
    } catch (error) {
      return {
        status: 'error' as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Marks the invoice paid (idempotent) and lifts past_due / unpaid.
   * Pushes the events to `events`; returns the paid invoice or the unchanged
   * one when it was not payable any more.
   */
  async function markPaid(
    invoice: Invoice,
    transactionId: string | null,
    events: PendingSubscriptionEvent[],
    recover = true,
    via: 'provider' | 'manual' = 'provider',
    /** Settled with another amount (`settlementOf`), only at this total. */
    settlement?: Partial<Invoice>,
  ) {
    const date = now();
    const paid = await db.update(
      'invoice',
      [
        { field: 'id', value: invoice.id },
        { field: 'status', operator: 'in', value: ['open', 'uncollectible'] },
        ...(settlement
          ? [{ field: 'total' as const, value: invoice.total }]
          : []),
      ],
      {
        ...settlement,
        status: 'paid',
        paidAt: date,
        nextAttemptAt: null,
        lastError: null,
        // `null` for a manual payment (bank transfer): a pending charge of the
        // invoice that still goes through is then reported as paid twice
        providerTransactionId: transactionId,
        // what `refundInvoice` pays back through the provider
        paidVia: via === 'manual' || transactionId !== null ? via : null,
        updatedAt: date,
      },
    );

    if (!paid) return invoice;

    events.push({
      type: 'invoice.paid',
      invoice: paid,
      customer: await getCustomerById(paid.customerId),
    });

    if (recover) await recoverIfSettled(paid, events);

    return paid;
  }

  /**
   * Lifts past_due / unpaid once no overdue invoice is left – `settled` was
   * just paid or voided.
   */
  async function recoverIfSettled(
    settled: Invoice,
    events: PendingSubscriptionEvent[],
  ) {
    if (!settled.subscriptionId) return;

    const subscription = await db.findOne('subscription', [
      { field: 'id', value: settled.subscriptionId },
    ]);

    if (
      !subscription ||
      (subscription.status !== 'past_due' && subscription.status !== 'unpaid')
    ) {
      return;
    }

    // overdue: in dunning, or past its due date – also one whose dunning
    // restarted because it moved from the QR-bill to the card
    const open = await db.findMany('invoice', {
      where: [
        { field: 'subscriptionId', value: subscription.id },
        { field: 'status', value: 'open' },
      ],
    });
    const stillOverdue = open.some(
      (invoice) =>
        invoice.attemptCount > 0 || invoice.dueAt.getTime() <= now().getTime(),
    );

    if (stillOverdue) return;

    const recovered = await setSubscriptionStatus(
      subscription,
      ['past_due', 'unpaid'],
      'active',
      {
        ...(subscription.status === 'unpaid'
          ? unlockedPeriod(subscription, settled)
          : {}),
        lockedAt: null,
      },
    );

    if (recovered) {
      events.push({ type: 'subscription.updated', subscription: recovered });
    }
  }

  /**
   * Period after the late payment of a locked (unpaid) subscription: the
   * plan is unlocked from now for what is left of the paid period. The time
   * it was unlocked before the lock (payment term and grace days, card
   * retries) counts, the locked time is not billed. Nothing left → the
   * period ends now and the next one is invoiced by the next `runDue`.
   */
  function unlockedPeriod(
    subscription: Subscription,
    settled: Invoice,
  ): Partial<Subscription> {
    const date = now();
    const start = subscription.currentPeriodStart.getTime();
    const length = subscription.currentPeriodEnd.getTime() - start;
    // locked before `lockedAt` was recorded: estimated from the invoice
    const lockedAt =
      subscription.lockedAt ??
      (settled.collectionMethod === 'send_invoice'
        ? endOfZurichDay(settled.dueAt, invoiceGraceDays)
        : addDays(
            settled.dueAt,
            retryDays.reduce((sum, days) => sum + days, 0),
          ));
    const served = Math.min(length, Math.max(0, lockedAt.getTime() - start));
    const end = new Date(date.getTime() + length - served);

    return {
      billingAnchor: end,
      currentPeriodStart: date,
      currentPeriodEnd: end,
      ...movedPause(subscription, end),
    };
  }

  async function markInvoicePaid(params: {
    invoiceId: string;
    transactionId?: string | null;
  }) {
    const invoice = await db.findOne('invoice', [
      { field: 'id', value: params.invoiceId },
    ]);

    if (!invoice) {
      throw new SubscriptionError('INVOICE_NOT_FOUND', 'Invoice not found');
    }

    if (invoice.status === 'void') {
      throw new SubscriptionError(
        'INVALID_STATE',
        'This invoice was voided – nothing is owed for it',
      );
    }

    // the first invoice of an unfinished card checkout: marking it paid
    // would not activate anything (there is no payment method to renew with)
    const subscription = invoice.subscriptionId
      ? await db.findOne('subscription', [
          { field: 'id', value: invoice.subscriptionId },
        ])
      : null;

    if (
      subscription?.status === 'incomplete' ||
      subscription?.status === 'incomplete_expired'
    ) {
      throw new SubscriptionError(
        'INVALID_STATE',
        'This invoice belongs to an unfinished checkout',
      );
    }

    const events: PendingSubscriptionEvent[] = [];
    const paid = await markPaid(
      invoice,
      params.transactionId ?? null,
      events,
      true,
      'manual',
    );

    // the online payment link of the invoice would collect it a second time
    if (events.length > 0) await closePaymentPage(invoice.paymentReference);

    await emit(events);

    return paid;
  }

  /**
   * Bank payments (from `parseCamt()`) against open invoices: matched by the
   * structured reference of the payment slip, else by the invoice number in
   * the payer's message. A full payment marks the invoice paid (emails,
   * unlocking like any payment); everything else is reported for a look by
   * hand. Importing the same file again changes nothing.
   */
  async function reconcileBankPayments(params: {
    payments: BankPayment[];
    /** Reference on the invoice's payment slip – `paymentSlip.reference`. */
    reference: (invoice: Invoice) => string;
  }): Promise<BankReconciliation> {
    const result: BankReconciliation = {
      paid: [],
      alreadyPaid: [],
      underpaid: [],
      unmatched: [],
    };
    const credits = params.payments.filter((payment) => payment.amount > 0);

    if (credits.length === 0) return result;

    const [open, settled] = await Promise.all([
      db.findMany('invoice', {
        where: [
          { field: 'status', operator: 'in', value: ['open', 'uncollectible'] },
        ],
        limit: 10_000,
      }),
      // a payment for an invoice paid already (twice, or the file again)
      db.findMany('invoice', {
        where: [{ field: 'status', value: 'paid' }],
        sortBy: { field: 'updatedAt', direction: 'desc' },
        limit: 1_000,
      }),
    ]);
    const referenceOf = new Map<string, string | null>();
    const refOf = (invoice: Invoice) => {
      if (!referenceOf.has(invoice.id)) {
        let reference: string | null = null;

        try {
          reference = normalizeReference(params.reference(invoice));
        } catch {
          // no reference for this invoice (e.g. a currency the slip lacks)
        }

        referenceOf.set(invoice.id, reference);
      }

      return referenceOf.get(invoice.id) ?? null;
    };
    const find = (invoices: Invoice[], payment: BankPayment) =>
      payment.reference
        ? invoices.find((invoice) => refOf(invoice) === payment.reference)
        : invoices.find((invoice) =>
            mentionsNumber(payment.message, invoice.number),
          );

    for (const payment of credits) {
      const invoice = find(open, payment);

      if (!invoice) {
        const paidBefore = find(settled, payment);

        if (paidBefore) {
          result.alreadyPaid.push({ payment, invoice: paidBefore });
        } else {
          result.unmatched.push({
            payment,
            reason: payment.reference ? 'unknown_reference' : 'no_reference',
          });
        }
        continue;
      }

      if (invoice.currency.toUpperCase() !== payment.currency) {
        result.unmatched.push({ payment, reason: 'currency' });
        continue;
      }

      if (payment.amount < invoice.total) {
        result.underpaid.push({
          payment,
          invoice,
          missing: invoice.total - payment.amount,
        });
        continue;
      }

      try {
        const paid = await markInvoicePaid({
          invoiceId: invoice.id,
          transactionId: `bank:${payment.id}`,
        });

        // paid in between by someone else (webhook, back office)
        if (paid.providerTransactionId !== `bank:${payment.id}`) {
          result.alreadyPaid.push({ payment, invoice: paid });
        } else {
          result.paid.push({
            payment,
            invoice: paid,
            overpaidBy: payment.amount - invoice.total,
          });
          // a second payment of the same invoice in this file
          settled.unshift(paid);
          open.splice(open.indexOf(invoice), 1);
        }
      } catch (error) {
        if (!(error instanceof SubscriptionError)) throw error;

        result.unmatched.push({ payment, reason: 'not_payable' });
      }
    }

    return result;
  }

  /** Nothing is owed any more; lifts past_due / unpaid like a payment. */
  async function voidInvoice(params: { invoiceId: string }) {
    const voided = await db.update(
      'invoice',
      [
        { field: 'id', value: params.invoiceId },
        { field: 'status', operator: 'in', value: ['open', 'uncollectible'] },
      ],
      { status: 'void', nextAttemptAt: null, updatedAt: now() },
    );

    if (!voided) return null;

    await closePaymentPage(voided.paymentReference);

    const events: PendingSubscriptionEvent[] = [];

    await recoverIfSettled(voided, events);
    await emit(events);

    return voided;
  }

  /**
   * Pays (part of) a paid invoice back – the credit note to it. Through the
   * provider's `refund()` when the invoice was paid there, else recorded as
   * `manual` (a bank transfer you make yourself). The invoice stays `paid`;
   * `refundedTotal` and `refunds` say what went back. The subscription is
   * not touched – cancel it separately.
   */
  async function refundInvoice(params: {
    invoiceId: string;
    /** Tax included; default: everything not refunded yet. */
    amount?: number;
    reason?: string | null;
    /** Only record it, also for an invoice paid through the provider. */
    manual?: boolean;
  }): Promise<{ invoice: Invoice; refund: InvoiceRefund }> {
    if (
      params.amount !== undefined &&
      (!Number.isSafeInteger(params.amount) || params.amount <= 0)
    ) {
      throw new SubscriptionError(
        'INVALID_STATE',
        'amount must be a positive whole number (minor units)',
      );
    }

    // 1. record it – compare-and-set on the refunded total, so two refunds
    //    at once cannot pay back more than was paid
    let before: Invoice | null = null;
    let refund: InvoiceRefund | null = null;
    let result: Invoice | null = null;
    let viaProvider = false;

    for (let attempt = 0; attempt < 5 && !result; attempt++) {
      const invoice = await db.findOne('invoice', [
        { field: 'id', value: params.invoiceId },
      ]);

      if (!invoice) {
        throw new SubscriptionError('INVOICE_NOT_FOUND', 'Invoice not found');
      }
      if (invoice.status !== 'paid') {
        throw new SubscriptionError(
          'INVALID_STATE',
          'Only paid invoices can be refunded',
        );
      }

      const refunded = invoice.refundedTotal ?? 0;
      const refundable = invoice.total - refunded;
      const amount = params.amount ?? refundable;

      if (amount <= 0 || amount > refundable) {
        throw new SubscriptionError(
          'REFUND_TOO_HIGH',
          `At most ${refundable} can be refunded`,
        );
      }

      const transactionId = invoice.providerTransactionId;

      viaProvider =
        params.manual !== true &&
        transactionId !== null &&
        // rows paid before 0.6 have no `paidVia`: bank payments by their id
        (invoice.paidVia
          ? invoice.paidVia === 'provider'
          : !transactionId.startsWith('bank:')) &&
        provider?.refund !== undefined;
      refund = {
        id: generateId(),
        amount,
        tax: refundTax(invoice, amount),
        method: viaProvider ? 'provider' : 'manual',
        providerRefundId: null,
        reason: params.reason?.slice(0, 500) ?? null,
        createdAt: now().toISOString(),
      };
      before = invoice;
      result = await db.update(
        'invoice',
        [
          { field: 'id', value: invoice.id },
          { field: 'status', value: 'paid' },
          { field: 'refundedTotal', value: invoice.refundedTotal ?? null },
        ],
        {
          refundedTotal: refunded + amount,
          refunds: [...(invoice.refunds ?? []), refund],
          updatedAt: now(),
        },
      );
    }

    if (!result || !before || !refund) {
      throw new SubscriptionError('BUSY', 'Invoice is changing, try again');
    }

    // 2. the money
    if (viaProvider && provider?.refund) {
      const recorded = refund;
      let refundId: string;

      try {
        ({ refundId } = await provider.refund({
          transactionId: before.providerTransactionId!,
          amount: recorded.amount,
          currency: before.currency,
          reason: recorded.reason,
        }));
      } catch (error) {
        logger.error(
          { error, invoiceId: before.id },
          'subscriptions: provider refund failed',
        );

        if (
          (error as { outcomeUnknown?: unknown } | null)?.outcomeUnknown ===
          true
        ) {
          // it may have gone through: the refund stays recorded (without the
          // provider's id), so trying again cannot pay it back twice
          throw new SubscriptionError(
            'PROVIDER_UNAVAILABLE',
            'The refund may have gone through – check with the provider before refunding again',
          );
        }

        // nothing moved: take the record back
        await rewriteRefunds(before.id, (refunds) =>
          refunds.filter((entry) => entry.id !== recorded.id),
        );

        throw error instanceof SubscriptionError
          ? error
          : new SubscriptionError(
              'PROVIDER_UNAVAILABLE',
              'The provider refused the refund',
            );
      }

      // the money moved: only the record of its id may fail from here on
      result =
        (await rewriteRefunds(before.id, (refunds) =>
          refunds.map((entry) => {
            if (entry.id !== recorded.id) return entry;

            // the provider's notification may have been faster
            recorded.providerRefundId = entry.providerRefundId ?? refundId;

            return recorded;
          }),
        )) ?? result;
    }

    await emit([{ type: 'invoice.refunded', invoice: result, refund }]);

    return { invoice: result, refund };
  }

  /**
   * VAT share of a refund. The last one takes what is left, so all refunds
   * together give back exactly the invoice's tax.
   */
  function refundTax(invoice: Invoice, amount: number) {
    if (amount === invoice.total - (invoice.refundedTotal ?? 0)) {
      return (
        invoice.tax -
        (invoice.refunds ?? []).reduce((sum, entry) => sum + entry.tax, 0)
      );
    }

    return invoice.total === 0
      ? 0
      : Math.round((amount * invoice.tax) / invoice.total);
  }

  /**
   * A refund or chargeback the provider reports: one made in its dashboard is
   * recorded like `refundInvoice`; one made by `refundInvoice` is on record
   * already.
   */
  async function applyProviderRefund(
    invoiceId: string,
    event: Extract<ProviderEvent, { type: 'payment.refunded' }>,
    events: PendingSubscriptionEvent[],
  ) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const invoice = await db.findOne('invoice', [
        { field: 'id', value: invoiceId },
      ]);

      // e.g. the second payment of an invoice paid twice: it never counted
      if (
        invoice?.status !== 'paid' ||
        invoice.providerTransactionId !== event.transactionId ||
        invoice.currency.toUpperCase() !== event.currency.toUpperCase()
      ) {
        logger.info(
          { invoiceId, transactionId: event.transactionId },
          'subscriptions: refund of a payment that did not settle this invoice',
        );
        return;
      }

      const refunds = invoice.refunds ?? [];

      if (refunds.some((entry) => entry.providerRefundId === event.refundId)) {
        return;
      }

      // our own refund: reported before its id was stored, or the provider
      // answered it with the id of the payment
      const own = refunds.find(
        (entry) =>
          entry.method === 'provider' &&
          entry.amount === event.amount &&
          (entry.providerRefundId === null ||
            entry.providerRefundId === event.transactionId),
      );

      if (own) {
        await rewriteRefunds(invoiceId, (current) =>
          current.map((entry) =>
            entry.id === own.id
              ? { ...entry, providerRefundId: event.refundId }
              : entry,
          ),
        );
        return;
      }

      const refunded = invoice.refundedTotal ?? 0;
      const amount = Math.min(event.amount, invoice.total - refunded);

      if (amount <= 0) return;

      const refund: InvoiceRefund = {
        id: generateId(),
        amount,
        tax: refundTax(invoice, amount),
        method: 'provider',
        providerRefundId: event.refundId,
        reason: null,
        ...(event.chargeback ? { chargeback: true as const } : {}),
        createdAt: now().toISOString(),
      };
      const updated = await db.update(
        'invoice',
        [
          { field: 'id', value: invoice.id },
          { field: 'status', value: 'paid' },
          { field: 'refundedTotal', value: invoice.refundedTotal ?? null },
        ],
        {
          refundedTotal: refunded + amount,
          refunds: [...refunds, refund],
          updatedAt: now(),
        },
      );

      if (updated) {
        events.push({ type: 'invoice.refunded', invoice: updated, refund });
        return;
      }
    }

    // answered 500: the provider delivers the notification again
    throw new SubscriptionError('BUSY', 'Invoice is changing, try again');
  }

  /** Rewrites the refunds of an invoice (compare-and-set on the total). */
  async function rewriteRefunds(
    invoiceId: string,
    change: (refunds: InvoiceRefund[]) => InvoiceRefund[],
  ) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await db.findOne('invoice', [
        { field: 'id', value: invoiceId },
      ]);

      if (!current) return null;

      const refunds = change(current.refunds ?? []);
      const updated = await db.update(
        'invoice',
        [
          { field: 'id', value: invoiceId },
          { field: 'refundedTotal', value: current.refundedTotal ?? null },
        ],
        {
          refunds,
          refundedTotal: refunds.reduce((sum, entry) => sum + entry.amount, 0),
          updatedAt: now(),
        },
      );

      if (updated) return updated;
    }

    logger.error({ invoiceId }, 'subscriptions: refund record not updated');
    return null;
  }

  async function recordChargeFailure(
    invoice: Invoice,
    error: string,
    events: PendingSubscriptionEvent[],
  ) {
    const date = now();
    const attempt = invoice.attemptCount;
    const delay = retryDays[attempt - 1];
    const final = delay === undefined;

    const subscription = invoice.subscriptionId
      ? await db.findOne('subscription', [
          { field: 'id', value: invoice.subscriptionId },
        ])
      : null;

    // switched to invoice while this charge was running: no card dunning
    // (not even its final step) – the invoice is due by QR-bill right away
    // and invoice dunning takes over
    if (
      subscription?.collectionMethod === 'send_invoice' &&
      invoice.collectionMethod === 'charge_automatically'
    ) {
      await db.update(
        'invoice',
        [
          { field: 'id', value: invoice.id },
          { field: 'status', value: 'open' },
          { field: 'attemptCount', value: invoice.attemptCount },
          {
            field: 'providerTransactionId',
            value: invoice.providerTransactionId,
          },
        ],
        {
          collectionMethod: 'send_invoice',
          attemptCount: 0,
          dueAt: date,
          nextAttemptAt: date,
          lastError: error,
          providerTransactionId: null,
          updatedAt: date,
        },
      );
      return;
    }

    // compare-and-set: the webhook and the status check of `runDue` may
    // report the same declined charge – only the first one counts
    const updated = await db.update(
      'invoice',
      [
        { field: 'id', value: invoice.id },
        { field: 'status', value: 'open' },
        { field: 'attemptCount', value: invoice.attemptCount },
        {
          field: 'providerTransactionId',
          value: invoice.providerTransactionId,
        },
      ],
      {
        lastError: error,
        providerTransactionId: null,
        nextAttemptAt: final ? null : addDays(date, delay),
        ...(final && finalAction === 'cancel'
          ? { status: 'uncollectible' as const }
          : {}),
        updatedAt: date,
      },
    );

    if (!updated) return;

    const customer = await getCustomerById(invoice.customerId);

    events.push({
      type: 'invoice.payment_failed',
      invoice: updated,
      customer,
      error,
      final,
    });

    if (!subscription) return;

    await escalate(subscription, final, events);
  }

  /** past_due on the first failure, unpaid / canceled when dunning is over. */
  async function escalate(
    subscription: Subscription,
    final: boolean,
    events: PendingSubscriptionEvent[],
  ) {
    if (!final) {
      const pastDue = await setSubscriptionStatus(
        subscription,
        ['active', 'trialing'],
        'past_due',
      );

      if (pastDue) {
        events.push({ type: 'subscription.past_due', subscription: pastDue });
      }

      return;
    }

    if (finalAction === 'cancel') {
      await emit(events.splice(0));
      await endSubscription(subscription, now(), { reason: 'unpaid' });
      return;
    }

    const unpaid = await setSubscriptionStatus(
      subscription,
      ['active', 'trialing', 'past_due'],
      'unpaid',
      { lockedAt: now() },
    );

    if (unpaid) {
      events.push({ type: 'subscription.unpaid', subscription: unpaid });
    }
  }

  // --------------------------------------------------------------- webhooks

  async function applyProviderEvent(event: ProviderEvent) {
    const events: PendingSubscriptionEvent[] = [];

    if (event.referenceId.startsWith(CHECKOUT_PREFIX)) {
      const checkout = await db.findOne('checkout', [
        { field: 'id', value: event.referenceId.slice(CHECKOUT_PREFIX.length) },
      ]);

      if (!checkout) {
        logger.info(
          { referenceId: event.referenceId },
          'subscriptions: unknown checkout',
        );
        return;
      }

      await applyCheckoutEvent(checkout, event, events);
    } else if (event.referenceId.startsWith(INVOICE_PREFIX)) {
      const invoiceId = invoiceIdFromReference(event.referenceId);
      const invoice = invoiceId
        ? await db.findOne('invoice', [{ field: 'id', value: invoiceId }])
        : null;

      if (!invoice) {
        logger.info(
          { referenceId: event.referenceId },
          'subscriptions: unknown invoice',
        );
        return;
      }

      if (event.type === 'payment.succeeded') {
        await settle(invoice.id, event, events);
      }

      if (event.type === 'payment.refunded') {
        await applyProviderRefund(invoice.id, event, events);
      }

      if (
        event.type === 'payment.failed' &&
        invoice.status === 'open' &&
        invoice.providerTransactionId === event.transactionId
      ) {
        await recordChargeFailure(invoice, event.error, events);
      }
    }

    await emit(events);
  }

  /**
   * How a payment settles the invoice: `{}` when it is the invoice's total.
   * A payment page opened before a reminder fee was added still asks for the
   * amount without it: that pays the invoice too, and the fee is dropped.
   * `null` = another amount or currency.
   */
  function settlementOf(
    invoice: Invoice,
    event: { amount: number; currency: string },
  ): Partial<Invoice> | null {
    const currency = invoice.currency.toUpperCase();

    if (event.currency.toUpperCase() !== currency) return null;
    if (event.amount === invoice.total) return {};

    const unrounded = invoice.total - (invoice.rounding ?? 0);
    let lines = invoice.lines;
    let dropped = 0;

    for (;;) {
      const last = lines[lines.length - 1];

      if (!last?.reminderFee) return null;

      lines = lines.slice(0, -1);
      dropped += last.amount;

      const rounding = event.amount - (unrounded - dropped);
      const matches =
        rounding === 0 ||
        // 5-Rappen rounding of the total without the fee
        (currency === 'CHF' &&
          event.amount % 5 === 0 &&
          Math.abs(rounding) <= 2);

      if (!matches) continue;

      return {
        lines,
        subtotal: invoice.subtotal - dropped,
        taxes:
          invoice.taxes
            ?.map((entry) =>
              entry.rateBps === 0
                ? { ...entry, net: entry.net - dropped }
                : entry,
            )
            .filter((entry) => entry.rateBps !== 0 || entry.net !== 0) ?? null,
        total: event.amount,
        rounding,
      };
    }
  }

  /** Books a payment on its invoice, or reports it as unexpected. */
  async function settle(
    invoiceId: string,
    event: Extract<ProviderEvent, { type: 'payment.succeeded' }>,
    events: PendingSubscriptionEvent[],
  ) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const invoice = await db.findOne('invoice', [
        { field: 'id', value: invoiceId },
      ]);

      if (!invoice) return;

      if (invoice.status === 'paid' || invoice.status === 'void') {
        // the same payment, reported again
        if (
          invoice.status === 'paid' &&
          invoice.providerTransactionId === event.transactionId
        ) {
          return;
        }

        reportUnexpectedPayment(
          invoice,
          event,
          invoice.status === 'paid' ? 'already_paid' : 'void',
          events,
        );
        return;
      }

      const settlement = settlementOf(invoice, event);

      if (!settlement) {
        reportUnexpectedPayment(invoice, event, 'amount_mismatch', events);
        return;
      }

      const paid = await markPaid(
        invoice,
        event.transactionId,
        events,
        true,
        'provider',
        settlement,
      );

      if (paid.status === 'paid') return;
      // changed since it was read (paid, voided, a reminder fee): look again
    }

    // answered 500: the provider delivers the notification again
    throw new SubscriptionError('BUSY', 'Invoice is changing, try again');
  }

  /**
   * Money that arrived and settles nothing: the invoice was paid already
   * (e.g. online while an automatic charge went through), was voided, or the
   * amount is another one. Somebody has to look at it (usually: refund it).
   */
  function reportUnexpectedPayment(
    invoice: Invoice,
    payment: { transactionId: string; amount: number; currency: string },
    reason: UnexpectedPaymentReason,
    events: PendingSubscriptionEvent[],
  ) {
    logger.error(
      {
        invoiceId: invoice.id,
        transactionId: payment.transactionId,
        paidWith: invoice.providerTransactionId,
        reason,
      },
      'subscriptions: unexpected payment – check it and refund it',
    );
    events.push({
      type: 'payment.unexpected',
      invoice,
      transactionId: payment.transactionId,
      amount: payment.amount,
      currency: payment.currency,
      reason,
    });
  }

  async function applyCheckoutEvent(
    checkout: Checkout,
    event: ProviderEvent,
    events: PendingSubscriptionEvent[],
  ) {
    const subscription = checkout.subscriptionId
      ? await db.findOne('subscription', [
          { field: 'id', value: checkout.subscriptionId },
        ])
      : null;

    if (event.type === 'payment.failed') {
      await db.update(
        'checkout',
        [
          { field: 'id', value: checkout.id },
          { field: 'status', value: 'open' },
        ],
        { status: 'failed', updatedAt: now() },
      );
      return;
    }

    if (event.type === 'payment.refunded') {
      if (checkout.invoiceId) {
        await applyProviderRefund(checkout.invoiceId, event, events);
      }
      return;
    }

    if (event.type === 'payment_method.saved') {
      const known = await db.findOne('paymentMethod', [
        { field: 'token', value: event.token },
      ]);

      // redelivered notification of a token we already know: done when the
      // checkout is, or when the token was replaced since (never reactivate
      // it). An open checkout means the first delivery failed half-way –
      // finish it with the saved payment method.
      if (
        known &&
        (checkout.status !== 'open' ||
          known.status !== 'active' ||
          known.customerId !== checkout.customerId)
      ) {
        return;
      }

      // under the customer lock (like `activate`): the live check, saving
      // the card and linking it cannot interleave with a concurrent checkout
      // or activation of the same customer
      const saved = await withTransaction(async (tx) => {
        await tx.update(
          'customer',
          [{ field: 'id', value: checkout.customerId }],
          { updatedAt: now() },
        );

        // the checkout of another subscription than the live one (a second
        // subscribe, or a late card update of an ended subscription) must not
        // replace – deactivate – the live one's payment method; `activate`
        // refuses a second subscribe and logs the refund
        if (subscription) {
          const live = await findLiveSubscription(checkout.customerId, tx);

          if (live && live.id !== subscription.id) return null;
        }

        // a concurrent delivery of the same notification may have saved it
        const existing =
          known ??
          (await tx.findOne('paymentMethod', [
            { field: 'token', value: event.token },
          ]));

        if (existing && existing.status !== 'active') return null;

        const paymentMethod =
          existing ?? (await savePaymentMethod(tx, checkout.customerId, event));

        if (subscription) {
          await tx.update(
            'subscription',
            [{ field: 'id', value: subscription.id }],
            {
              paymentMethodId: paymentMethod.id,
              ...(checkout.purpose === 'payment_method'
                ? { collectionMethod: 'charge_automatically' as const }
                : {}),
              updatedAt: nextUpdatedAt(subscription),
            },
          );
        }

        return { paymentMethod, created: !existing };
      });

      if (!saved) {
        if (!checkout.invoiceId && checkout.status === 'open') {
          await completeCheckout(checkout);

          if (checkout.purpose === 'subscribe' && subscription) {
            await activate(subscription, events);
          }
        }

        return;
      }

      const { paymentMethod } = saved;

      if (saved.created) {
        events.push({
          type: 'payment_method.updated',
          paymentMethod,
          customer: await getCustomerById(checkout.customerId),
        });
      }

      if (subscription) {
        // switched from invoice to card: the open invoices are charged to
        // the card on their due date instead of running into invoice dunning
        if (checkout.purpose === 'payment_method') {
          const invoices = await db.findMany('invoice', {
            where: [
              { field: 'subscriptionId', value: subscription.id },
              { field: 'status', value: 'open' },
              { field: 'collectionMethod', value: 'send_invoice' },
            ],
          });

          for (const invoice of invoices) {
            if (invoice.id === checkout.invoiceId) continue;

            await db.update(
              'invoice',
              [
                { field: 'id', value: invoice.id },
                { field: 'status', value: 'open' },
                { field: 'collectionMethod', value: 'send_invoice' },
              ],
              {
                collectionMethod: 'charge_automatically',
                attemptCount: 0,
                nextAttemptAt:
                  invoice.dueAt.getTime() > now().getTime()
                    ? invoice.dueAt
                    : now(),
                updatedAt: now(),
              },
            );
          }
        }

        // retry other outstanding invoices with the new payment method
        if (LIVE_STATUSES.includes(subscription.status)) {
          const outstanding = await db.findMany('invoice', {
            where: [
              { field: 'subscriptionId', value: subscription.id },
              { field: 'status', value: 'open' },
              { field: 'collectionMethod', value: 'charge_automatically' },
              { field: 'attemptCount', operator: 'gt', value: 0 },
            ],
          });

          for (const invoice of outstanding) {
            if (invoice.id === checkout.invoiceId) continue;
            // the old card is being charged right now
            if (isBeingCharged(invoice)) continue;

            // only the version that was read: a charge that claimed the
            // invoice since keeps its lease
            await db.update(
              'invoice',
              [
                { field: 'id', value: invoice.id },
                { field: 'status', value: 'open' },
                { field: 'attemptCount', value: invoice.attemptCount },
                { field: 'nextAttemptAt', value: invoice.nextAttemptAt },
              ],
              { nextAttemptAt: now(), updatedAt: now() },
            );
          }
        }
      }

      // nothing to pay in this checkout → it is done
      if (!checkout.invoiceId) {
        await completeCheckout(checkout);

        if (checkout.purpose === 'subscribe' && subscription) {
          await activate(subscription, events);
        }
      }

      return;
    }

    // payment.succeeded
    if (!checkout.invoiceId) return;

    const invoice = await db.findOne('invoice', [
      { field: 'id', value: checkout.invoiceId },
    ]);

    if (!invoice) return;

    const settles = settlementOf(invoice, event) !== null;

    // another amount activates nothing (`settle` reports it)
    if (settles && checkout.purpose === 'subscribe' && subscription) {
      await activate(subscription, events);
    }

    await settle(invoice.id, event, events);

    if (settles) await completeCheckout(checkout);
  }

  async function completeCheckout(checkout: Checkout) {
    await db.update('checkout', [{ field: 'id', value: checkout.id }], {
      status: 'completed',
      updatedAt: now(),
    });
  }

  /**
   * Saves the new card as the customer's only active payment method. The
   * insert comes first: a concurrent save of the same token fails on the
   * unique token instead of deactivating the card that was just saved.
   */
  async function savePaymentMethod(
    store: StorageAdapter,
    customerId: string,
    event: Extract<ProviderEvent, { type: 'payment_method.saved' }>,
  ) {
    const date = now();

    const paymentMethod = await store.create('paymentMethod', {
      id: generateId(),
      customerId,
      provider: provider.id,
      token: event.token,
      status: 'active',
      brand: event.details.brand,
      last4: event.details.last4,
      expiry: event.details.expiry,
      createdAt: date,
      updatedAt: date,
    });

    await store.update(
      'paymentMethod',
      [
        { field: 'customerId', value: customerId },
        { field: 'status', value: 'active' },
        { field: 'id', operator: 'ne', value: paymentMethod.id },
      ],
      { status: 'inactive', updatedAt: date },
    );

    return paymentMethod;
  }

  /**
   * incomplete → active/trialing. The period starts when the payment
   * arrives (the checkout may have taken a while). A payment that arrives
   * after the checkout expired still activates, unless another subscription
   * was started meanwhile.
   */
  async function activate(
    subscription: Subscription,
    events: PendingSubscriptionEvent[],
  ) {
    if (
      subscription.status !== 'incomplete' &&
      subscription.status !== 'incomplete_expired'
    ) {
      return;
    }

    const date = now();
    const trial = subscription.trialEnd !== null;
    const periodEnd = trial
      ? subscription.currentPeriodEnd
      : addIntervals(date, subscription.interval, 1);

    const outcome = await withTransaction(async (tx) => {
      // writing the customer row serializes the activations (and subscribes)
      // of one customer: two checkouts paid at the same time cannot both see
      // "no live subscription"
      await tx.update(
        'customer',
        [{ field: 'id', value: subscription.customerId }],
        { updatedAt: date },
      );

      // one live subscription per customer: concurrent card checkouts are
      // all `incomplete` (not live), so `subscribe` cannot rule out a second
      const live = await findLiveSubscription(subscription.customerId, tx);

      if (live && live.id !== subscription.id) {
        return { type: 'conflict' as const, liveId: live.id };
      }

      const activated = await tx.update(
        'subscription',
        [
          { field: 'id', value: subscription.id },
          {
            field: 'status',
            operator: 'in',
            value: ['incomplete', 'incomplete_expired'],
          },
        ],
        {
          status: trial ? 'trialing' : 'active',
          endedAt: null,
          currentPeriodStart: trial ? subscription.currentPeriodStart : date,
          currentPeriodEnd: periodEnd,
          billingAnchor: trial ? periodEnd : date,
          updatedAt: date,
        },
      );

      // went live: its promotion code is redeemed (paid already, so even
      // past `maxRedemptions` – checkouts that ran concurrently)
      if (activated?.discount?.promotionCodeId) {
        await countRedemption(tx, activated.discount.promotionCodeId, false);
      }

      // the payment method of the subscription that went live is the
      // customer's active one – a concurrent checkout of the same customer
      // may have saved (and activated) its own card meanwhile
      if (activated?.paymentMethodId) {
        await tx.update(
          'paymentMethod',
          [
            { field: 'customerId', value: subscription.customerId },
            { field: 'status', value: 'active' },
            { field: 'id', operator: 'ne', value: activated.paymentMethodId },
          ],
          { status: 'inactive', updatedAt: date },
        );
        await tx.update(
          'paymentMethod',
          [{ field: 'id', value: activated.paymentMethodId }],
          { status: 'active', updatedAt: date },
        );
      }

      return { type: 'activated' as const, activated };
    });

    if (outcome.type === 'conflict') {
      logger.error(
        { subscriptionId: subscription.id, liveSubscriptionId: outcome.liveId },
        'subscriptions: checkout completed while another subscription is live – refund manually',
      );

      if (subscription.status === 'incomplete') {
        await expireIncomplete(subscription);
      }

      return;
    }

    const { activated } = outcome;

    if (!activated) return;

    if (subscription.status === 'incomplete_expired') {
      // the expiry voided the first invoice; the payment settles it after all
      // (a free one – 100 % coupon – is settled at once again)
      const [voided] = await db.findMany('invoice', {
        where: [
          { field: 'subscriptionId', value: subscription.id },
          { field: 'reason', value: 'subscription_create' },
          { field: 'status', value: 'void' },
        ],
        limit: 1,
      });

      if (voided) {
        await db.update(
          'invoice',
          [
            { field: 'id', value: voided.id },
            { field: 'status', value: 'void' },
          ],
          voided.total === 0
            ? { status: 'paid', paidAt: date, updatedAt: date }
            : { status: 'open', updatedAt: date },
        );
      }
    }

    events.push({ type: 'subscription.activated', subscription: activated });

    // a free first period (100 % coupon) was settled on creation: its
    // receipt goes out now that the subscription started
    const [first] = await db.findMany('invoice', {
      where: [
        { field: 'subscriptionId', value: subscription.id },
        { field: 'reason', value: 'subscription_create' },
        { field: 'status', value: 'paid' },
        { field: 'total', value: 0 },
      ],
      limit: 1,
    });

    if (first) {
      events.push(
        ...invoiceCreatedEvents(first, await getCustomerById(first.customerId)),
      );
    }
  }

  /**
   * Checkout / invoice a webhook reference belongs to – a cheap DB check
   * before a provider verifies a webhook with its API.
   */
  async function knownReference(
    referenceId: string,
  ): Promise<WebhookReference | null> {
    if (referenceId.startsWith(CHECKOUT_PREFIX)) {
      const id = referenceId.slice(CHECKOUT_PREFIX.length);
      const known =
        Boolean(id) &&
        Boolean(await db.findOne('checkout', [{ field: 'id', value: id }]));

      return known ? { kind: 'checkout', id } : null;
    }

    if (referenceId.startsWith(INVOICE_PREFIX)) {
      const id = invoiceIdFromReference(referenceId);
      const known =
        Boolean(id) &&
        Boolean(await db.findOne('invoice', [{ field: 'id', value: id }]));

      return known ? { kind: 'invoice', id } : null;
    }

    return null;
  }

  /**
   * Webhook endpoint: `export const POST = (req) => subscriptions.handleWebhook(req)`.
   * 200 = processed or irrelevant, 400 = rejected, 429 = rate limited,
   * 500 = retry later.
   */
  async function handleWebhook(
    request: Request,
    params: {
      /**
       * Called before a known checkout / invoice is verified with the
       * provider's API (one API call each): a rate limit per reference, so
       * a customer cannot loop the public endpoint with their own invoice
       * and exhaust the provider's API quota. Keep its state in shared
       * storage when the app runs serverless.
       */
      beforeVerify?: (
        reference: WebhookReference,
      ) => RateLimitDecision | Promise<RateLimitDecision>;
    } = {},
  ): Promise<Response> {
    try {
      const events = await provider.parseWebhook(request, {
        isKnownReference: async (referenceId) => {
          const reference = await knownReference(referenceId);

          if (!reference) return false;

          const decision = await params.beforeVerify?.(reference);

          if (decision && !decision.allowed) {
            throw new SubscriptionError(
              'RATE_LIMITED',
              `Too many webhooks for ${reference.kind} ${reference.id}`,
              decision.retryAfterSeconds,
            );
          }

          return true;
        },
      });

      for (const event of events) {
        await applyProviderEvent(event);
      }

      return Response.json({ received: true, events: events.length });
    } catch (error) {
      if (
        error instanceof SubscriptionError &&
        error.code === 'WEBHOOK_INVALID'
      ) {
        logger.error(
          { error: error.message },
          'subscriptions: webhook rejected',
        );
        // no details: the endpoint is public
        return Response.json({ error: 'WEBHOOK_INVALID' }, { status: 400 });
      }

      if (error instanceof SubscriptionError && error.code === 'RATE_LIMITED') {
        logger.error(
          { error: error.message },
          'subscriptions: webhook rate limited',
        );
        // the provider delivers again later
        return Response.json(
          { error: 'RATE_LIMITED' },
          {
            status: 429,
            headers: retryAfterHeader(error.retryAfterSeconds),
          },
        );
      }

      logger.error({ error }, 'subscriptions: webhook failed');
      return Response.json(
        { error: 'Webhook processing failed' },
        { status: 500 },
      );
    }
  }

  // ---------------------------------------------------------------- runDue

  /**
   * Call regularly (every few minutes) from a cron job. Safe to run
   * concurrently: every step claims its row with a compare-and-set first.
   */
  async function runDue(
    params: { limit?: number } = {},
  ): Promise<RunDueSummary> {
    const limit = params.limit ?? 100;
    const summary: RunDueSummary = {
      expiredCheckouts: 0,
      renewed: 0,
      paused: 0,
      canceled: 0,
      charged: 0,
      failed: 0,
      overdue: 0,
      trialReminders: 0,
      postponed: 0,
      saturated: false,
    };

    // 1. unfinished checkouts (a failed payment leaves the checkout `failed`,
    //    its subscription `incomplete` – both expire like an abandoned one)
    const date = now();
    const unfinished: Checkout['status'][] = ['open', 'failed'];
    const staleCheckouts = await db.findMany('checkout', {
      where: [
        { field: 'status', operator: 'in', value: unfinished },
        { field: 'expiresAt', operator: 'lte', value: date },
      ],
      limit,
    });

    for (const checkout of staleCheckouts) {
      const expired = await db.update(
        'checkout',
        [
          { field: 'id', value: checkout.id },
          { field: 'status', operator: 'in', value: unfinished },
        ],
        { status: 'expired', updatedAt: now() },
      );

      if (!expired) continue;

      summary.expiredCheckouts += 1;

      if (checkout.purpose === 'subscribe' && checkout.subscriptionId) {
        const subscription = await db.findOne('subscription', [
          { field: 'id', value: checkout.subscriptionId },
        ]);

        if (subscription?.status === 'incomplete') {
          await expireIncomplete(subscription);
        }
      }
    }

    // 2. period ends (past_due / unpaid ones only when they are meant to end;
    //    they renew once their invoice is settled)
    const renewing = await db.findMany('subscription', {
      where: [
        { field: 'status', operator: 'in', value: ['active', 'trialing'] },
        { field: 'currentPeriodEnd', operator: 'lte', value: now() },
      ],
      sortBy: { field: 'currentPeriodEnd', direction: 'asc' },
      limit,
    });

    // paused subscriptions whose resume date came
    const resumingPaused = await findResumable(limit);

    const endingWhileOverdue = await db.findMany('subscription', {
      where: [
        { field: 'status', operator: 'in', value: ['past_due', 'unpaid'] },
        { field: 'cancelAtPeriodEnd', value: true },
        { field: 'currentPeriodEnd', operator: 'lte', value: now() },
      ],
      limit,
    });

    for (const subscription of [
      ...renewing,
      ...resumingPaused,
      ...endingWhileOverdue,
    ]) {
      try {
        const result = await renew(subscription);

        if (result === 'renewed') summary.renewed += 1;
        if (result === 'paused') summary.paused += 1;
        if (result === 'canceled') summary.canceled += 1;
      } catch (error) {
        logger.error(
          { error, subscriptionId: subscription.id },
          'subscriptions: renewal failed',
        );
      }
    }

    // 3. reminders before a trial ends (canceled ones end without a charge)
    const trialsEnding =
      trialReminderDays > 0
        ? await db.findMany('subscription', {
            where: [
              { field: 'status', value: 'trialing' },
              { field: 'trialReminderAt', value: null },
              { field: 'cancelAtPeriodEnd', value: false },
              {
                field: 'currentPeriodEnd',
                operator: 'lte',
                value: addDays(now(), trialReminderDays),
              },
            ],
            sortBy: { field: 'currentPeriodEnd', direction: 'asc' },
            limit,
          })
        : [];

    for (const subscription of trialsEnding) {
      try {
        if (await remindTrialEnd(subscription)) summary.trialReminders += 1;
      } catch (error) {
        logger.error(
          { error, subscriptionId: subscription.id },
          'subscriptions: trial reminder failed',
        );
      }
    }

    // 4. charges, retries and invoice dunning
    const due = await db.findMany('invoice', {
      where: [
        { field: 'status', value: 'open' },
        { field: 'nextAttemptAt', operator: 'lte', value: now() },
      ],
      sortBy: { field: 'nextAttemptAt', direction: 'asc' },
      limit,
    });

    summary.saturated = [
      staleCheckouts,
      renewing,
      resumingPaused,
      endingWhileOverdue,
      trialsEnding,
      due,
    ].some((batch) => batch.length >= limit);

    for (const invoice of due) {
      try {
        const result = await collect(invoice);

        if (result === 'paid') summary.charged += 1;
        if (result === 'failed') summary.failed += 1;
        if (result === 'overdue') summary.overdue += 1;
        if (result === 'postponed') summary.postponed += 1;
      } catch (error) {
        logger.error(
          { error, invoiceId: invoice.id },
          'subscriptions: collection failed',
        );
      }
    }

    return summary;
  }

  /**
   * Paused subscriptions whose resume date came. Those that wait for an
   * overdue invoice are skipped, not counted: they must not fill the batch
   * and keep the others from resuming.
   */
  async function findResumable(limit: number) {
    const resumable: Subscription[] = [];
    let after: string | null = null;

    for (;;) {
      const batch: Subscription[] = await db.findMany('subscription', {
        where: [
          { field: 'status', value: 'paused' },
          { field: 'resumesAt', operator: 'lte', value: now() },
          ...(after
            ? [{ field: 'id' as const, operator: 'gt' as const, value: after }]
            : []),
        ],
        sortBy: { field: 'id', direction: 'asc' },
        limit,
      });
      const last = batch[batch.length - 1];

      if (!last) return resumable;

      const unsettled = await db.findMany('invoice', {
        where: [
          {
            field: 'customerId',
            operator: 'in',
            value: batch.map((subscription) => subscription.customerId),
          },
          { field: 'status', operator: 'in', value: ['open', 'uncollectible'] },
        ],
      });
      const owing = new Set(
        unsettled
          .filter(
            (invoice) =>
              invoice.status === 'uncollectible' || isOverdue(invoice),
          )
          .map((invoice) => invoice.customerId),
      );

      for (const subscription of batch) {
        if (owing.has(subscription.customerId)) continue;

        resumable.push(subscription);

        if (resumable.length >= limit) return resumable;
      }

      if (batch.length < limit) return resumable;

      after = last.id;
    }
  }

  /**
   * Marks the trial reminder as done (compare-and-set, so concurrent runs
   * send it once) and emits `subscription.trial_will_end` – unless the trial
   * is not longer than the reminder lead, ends before the next run sees it or
   * its first paid period costs nothing.
   */
  async function remindTrialEnd(subscription: Subscription) {
    const date = now();
    const marked = await db.update(
      'subscription',
      [
        { field: 'id', value: subscription.id },
        { field: 'status', value: 'trialing' },
        { field: 'trialReminderAt', value: null },
        { field: 'cancelAtPeriodEnd', value: false },
      ],
      { trialReminderAt: date, updatedAt: date },
    );

    if (!marked) return false;

    const end = marked.currentPeriodEnd.getTime();

    if (
      end <= addDays(marked.currentPeriodStart, trialReminderDays).getTime() ||
      end <= date.getTime()
    ) {
      return false;
    }

    const amount = grossAmount(
      nextPeriodAmount(marked),
      options.tax,
      plansById.get(marked.planId)?.taxRateBps,
    );

    // nothing to pay at the end (a full discount): nothing to remind of
    if (amount === 0) return false;

    await emit([
      {
        type: 'subscription.trial_will_end',
        subscription: marked,
        amount,
      },
    ]);

    return true;
  }

  async function renew(
    subscription: Subscription,
  ): Promise<'renewed' | 'paused' | 'canceled' | 'skipped'> {
    // past_due / unpaid subscriptions are not renewed until the invoice is
    // settled – except when they are meant to end anyway
    const resuming = subscription.status === 'paused';
    const renewable =
      subscription.status === 'active' ||
      subscription.status === 'trialing' ||
      resuming;

    // the batch was read before: a change made since (resume, plan change)
    // wins – the subscription is renewed with it by the next run
    const unchangedSince = subscription.updatedAt;

    if (subscription.cancelAtPeriodEnd) {
      const ended = await endSubscription(
        subscription,
        subscription.currentPeriodEnd,
        { unchangedSince },
      );

      return ended.status === 'canceled' ? 'canceled' : 'skipped';
    }

    if (!renewable) return 'skipped';

    // a paused subscription resumes once what it owes is paid
    if (resuming && (await findOverdueInvoice(subscription.customerId))) {
      return 'skipped';
    }

    // a scheduled pause starts instead of the next period
    if (subscription.pauseAt && !resuming) {
      const paused = await db.update(
        'subscription',
        [
          { field: 'id', value: subscription.id },
          { field: 'status', value: 'active' },
          { field: 'updatedAt', value: unchangedSince },
        ],
        {
          status: 'paused',
          pausedAt: subscription.currentPeriodEnd,
          pauseAt: null,
          updatedAt: nextUpdatedAt(subscription),
        },
      );

      if (!paused) return 'skipped';

      await emit([{ type: 'subscription.paused', subscription: paused }]);

      return 'paused';
    }

    const planId = subscription.scheduledPlanId ?? subscription.planId;
    const interval = subscription.scheduledInterval ?? subscription.interval;
    const plan = plansById.get(planId);
    const switches =
      planId !== subscription.planId || interval !== subscription.interval;
    // a running subscription keeps the price it was bought at; a scheduled
    // change of plan or interval takes the current price
    const price: PlanPrice | undefined = switches
      ? plan?.prices[interval]
      : plan && {
          ...plan.prices[interval],
          amount: subscription.unitAmount,
          currency: subscription.currency,
        };

    if (!plan || !price) {
      logger.error(
        { subscriptionId: subscription.id, planId, interval },
        'subscriptions: plan is not purchasable any more – ending subscription',
      );
      const ended = await endSubscription(
        subscription,
        subscription.currentPeriodEnd,
        { unchangedSince },
      );

      return ended.status === 'canceled' ? 'canceled' : 'skipped';
    }

    const reanchor =
      interval !== subscription.interval || subscription.status === 'trialing';
    // after a pause the new period starts the day it resumes
    const periodStart = resuming ? now() : subscription.currentPeriodEnd;
    const anchor =
      reanchor || resuming ? periodStart : subscription.billingAnchor;
    const periodEnd = nextPeriodEnd(anchor, interval, periodStart);
    const customer = await getCustomerById(subscription.customerId);
    // usage of the period that ended, charged with the next one
    const usage = await usageLines({
      customer,
      subscription,
      plan: plansById.get(subscription.planId) ?? null,
      periodStart: subscription.currentPeriodStart,
      periodEnd: subscription.currentPeriodEnd,
      reason: 'renewal',
    });
    const quantity = subscription.scheduledQuantity ?? quantityOf(subscription);
    const reserved = await reserveInvoice();
    const period = periodInvoiceLines(
      subscription.discount,
      plan,
      interval,
      price,
      periodStart,
      periodEnd,
      quantity,
    );

    const result = await withTransaction(async (tx) => {
      const renewed = await tx.update(
        'subscription',
        [
          { field: 'id', value: subscription.id },
          { field: 'currentPeriodEnd', value: subscription.currentPeriodEnd },
          {
            field: 'status',
            operator: 'in',
            value: ['active', 'trialing', 'paused'],
          },
          { field: 'updatedAt', value: unchangedSince },
        ],
        {
          status: 'active',
          pausedAt: null,
          resumesAt: null,
          planId,
          interval,
          unitAmount: price.amount,
          quantity,
          currency: price.currency,
          billingAnchor: anchor,
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          scheduledPlanId: null,
          scheduledInterval: null,
          scheduledQuantity: null,
          discount: period.discount,
          updatedAt: nextUpdatedAt(subscription),
        },
      );

      if (!renewed) return null;

      const invoice = await createInvoice(
        tx,
        {
          customerId: subscription.customerId,
          subscriptionId: subscription.id,
          reason: 'subscription_cycle',
          collectionMethod: subscription.collectionMethod,
          currency: price.currency,
          lines: [...period.lines, ...usage],
          periodStart,
          periodEnd,
          billingKey: `${subscription.id}:cycle:${periodStart.toISOString()}`,
          schedule: true,
        },
        reserved,
      );

      return { renewed, invoice };
    });

    if (!result) return 'skipped';

    await emit([
      {
        type: resuming ? 'subscription.resumed' : 'subscription.renewed',
        subscription: result.renewed,
      },
      ...invoiceCreatedEvents(result.invoice, customer),
    ]);

    // charged by step 3 of the same `runDue` (the invoice is due now)
    return 'renewed';
  }

  async function collect(
    invoice: Invoice,
  ): Promise<
    'paid' | 'failed' | 'pending' | 'postponed' | 'overdue' | 'skipped'
  > {
    const subscription = invoice.subscriptionId
      ? await db.findOne('subscription', [
          { field: 'id', value: invoice.subscriptionId },
        ])
      : null;

    // an ended subscription's invoices are not collected any more – except
    // its final invoice (usage of the last period)
    if (
      subscription &&
      !LIVE_STATUSES.includes(subscription.status) &&
      invoice.reason !== 'subscription_final'
    ) {
      await db.update('invoice', [{ field: 'id', value: invoice.id }], {
        nextAttemptAt: null,
        updatedAt: now(),
      });
      return 'skipped';
    }

    if (invoice.collectionMethod === 'send_invoice') {
      return invoiceDunningStep(invoice, subscription);
    }

    // switched to invoice while a card charge of this invoice was running,
    // and that charge failed: it continues as a QR invoice, not on the card
    if (
      subscription?.collectionMethod === 'send_invoice' &&
      invoice.providerTransactionId === null
    ) {
      const moved = await moveToInvoice(invoice);

      if (!moved) return 'skipped';

      return moved.dueAt.getTime() <= now().getTime()
        ? invoiceDunningStep(moved, subscription)
        : 'skipped';
    }

    return chargeInvoice(invoice, subscription);
  }

  /**
   * The invoice with a reminder fee added: a line without VAT on top of the
   * totals it was issued with (its other lines keep their VAT).
   */
  function addReminderFee(
    invoice: Invoice,
    step: number,
    fee: number,
  ): Partial<Invoice> {
    const taxes = invoice.taxes ?? [
      { rateBps: invoice.taxRateBps, net: invoice.subtotal, tax: invoice.tax },
    ];
    const free = taxes.find((entry) => entry.rateBps === 0);
    const unrounded = invoice.total - (invoice.rounding ?? 0) + fee;
    const rounds =
      (invoice.rounding ?? 0) !== 0 ||
      (options.tax?.roundToFiveRappen === true &&
        invoice.currency.toUpperCase() === 'CHF');
    const total = rounds ? roundToFive(unrounded) : unrounded;

    return {
      lines: [
        ...invoice.lines,
        {
          description: reminderFeeText(step),
          amount: fee,
          taxRateBps: 0,
          reminderFee: true,
        },
      ],
      subtotal: invoice.subtotal + fee,
      taxes: free
        ? taxes.map((entry) =>
            entry === free ? { ...entry, net: entry.net + fee } : entry,
          )
        : [...taxes, { rateBps: 0, net: fee, tax: 0 }],
      total,
      rounding: total - unrounded,
    };
  }

  async function invoiceDunningStep(
    invoice: Invoice,
    subscription: Subscription | null,
  ) {
    const step = invoice.attemptCount + 1;
    const final = step >= 2;
    // a reminder fee (no VAT: a fee is no supply) raises what is owed
    const fee = reminderFees[step - 1] ?? 0;
    const withFee = fee > 0 ? addReminderFee(invoice, step, fee) : null;

    const claimed = await db.update(
      'invoice',
      [
        { field: 'id', value: invoice.id },
        { field: 'status', value: 'open' },
        { field: 'attemptCount', value: invoice.attemptCount },
      ],
      {
        attemptCount: step,
        // the payment link was made for the old total: a new one is made
        // for the new total (`payInvoice`)
        ...(withFee
          ? { ...withFee, paymentUrl: null, paymentReference: null }
          : {}),
        // the grace days start with the due date – or with this reminder when
        // it is late (`runDue` did not run): never two steps in a row
        nextAttemptAt: final
          ? null
          : endOfZurichDay(
              now().getTime() > addDays(invoice.dueAt, 1).getTime()
                ? now()
                : invoice.dueAt,
              invoiceGraceDays,
            ),
        ...(final && finalAction === 'cancel'
          ? { status: 'uncollectible' as const }
          : {}),
        updatedAt: now(),
      },
    );

    if (!claimed) return 'skipped';

    if (withFee) await closePaymentPage(invoice.paymentReference);

    const events: PendingSubscriptionEvent[] = [
      {
        type: 'invoice.overdue',
        invoice: claimed,
        customer: await getCustomerById(invoice.customerId),
        final,
      },
    ];

    if (subscription) {
      await escalate(subscription, final, events);
    }

    await emit(events);

    return 'overdue';
  }

  async function chargeInvoice(
    invoice: Invoice,
    subscription: Subscription | null,
  ): Promise<'paid' | 'failed' | 'pending' | 'postponed' | 'skipped'> {
    const events: PendingSubscriptionEvent[] = [];

    // a previous charge is still being processed by the provider
    if (invoice.providerTransactionId && provider.getTransactionStatus) {
      let status: 'succeeded' | 'pending' | 'failed';

      try {
        status = await provider.getTransactionStatus(
          invoice.providerTransactionId,
        );
      } catch (error) {
        // provider unreachable: same as a charge `error`, ask again in an hour
        await db.update('invoice', [{ field: 'id', value: invoice.id }], {
          nextAttemptAt: addHours(now(), 1),
          updatedAt: now(),
        });
        logger.error(
          { error, invoiceId: invoice.id },
          'subscriptions: payment provider error, status check postponed',
        );
        return 'postponed';
      }

      if (status === 'succeeded') {
        await markPaid(invoice, invoice.providerTransactionId, events);
        await closePaymentPage(invoice.paymentReference);
        await emit(events);
        return 'paid';
      }

      if (status === 'pending') {
        await db.update('invoice', [{ field: 'id', value: invoice.id }], {
          nextAttemptAt: addHours(now(), CHARGE_LEASE_HOURS),
          updatedAt: now(),
        });
        return 'pending';
      }

      // 'failed': the pending charge was declined (its webhook did not
      // arrive) – a dunning attempt like any other decline, retried on the
      // dunning schedule instead of right away
      await recordChargeFailure(invoice, 'Charge declined', events);
      await emit(events);
      return 'failed';
    }

    // a pending charge the provider cannot be asked about: only its webhook
    // settles it – charging again could take the money twice
    if (invoice.providerTransactionId) {
      await db.update('invoice', [{ field: 'id', value: invoice.id }], {
        nextAttemptAt: addHours(now(), CHARGE_LEASE_HOURS),
        updatedAt: now(),
      });
      logger.error(
        {
          invoiceId: invoice.id,
          transactionId: invoice.providerTransactionId,
        },
        'subscriptions: charge still pending, waiting for the webhook',
      );
      return 'pending';
    }

    const attempt = invoice.attemptCount + 1;
    const claimed = await db.update(
      'invoice',
      [
        { field: 'id', value: invoice.id },
        { field: 'status', value: 'open' },
        { field: 'attemptCount', value: invoice.attemptCount },
      ],
      {
        attemptCount: attempt,
        providerTransactionId: null,
        // marks the charge as running until its result sets it again
        // (`isBeingCharged`)
        lastError: null,
        // lease: if this process dies mid-charge the invoice is retried later
        // (the provider's webhook usually marks it paid long before)
        nextAttemptAt: addHours(now(), CHARGE_LEASE_HOURS),
        updatedAt: now(),
      },
    );

    if (!claimed) return 'skipped';

    const paymentMethodId = subscription?.paymentMethodId;
    const paymentMethod = paymentMethodId
      ? await db.findOne('paymentMethod', [
          { field: 'id', value: paymentMethodId },
          { field: 'status', value: 'active' },
        ])
      : await db.findOne('paymentMethod', [
          { field: 'customerId', value: invoice.customerId },
          { field: 'status', value: 'active' },
        ]);

    const result = paymentMethod
      ? await safeCharge(paymentMethod, claimed, attempt)
      : {
          status: 'failed' as const,
          error: 'No payment method on file',
          retryable: false,
        };

    if (result.status === 'succeeded') {
      const paid = await markPaid(claimed, result.transactionId, events);

      // e.g. paid on its payment page while the charge was running
      if (paid.status !== 'paid') {
        await settle(
          invoice.id,
          {
            type: 'payment.succeeded',
            referenceId: `${INVOICE_PREFIX}${invoice.id}_${attempt}`,
            transactionId: result.transactionId,
            amount: claimed.total,
            currency: claimed.currency,
          },
          events,
        );
      }

      await closePaymentPage(invoice.paymentReference);
      await emit(events);
      return 'paid';
    }

    // only the claimed version: never undo what happened to the invoice
    // meanwhile (e.g. a webhook marked it paid)
    const stillClaimed = [
      { field: 'id' as const, value: invoice.id },
      { field: 'status' as const, value: 'open' as const },
      { field: 'attemptCount' as const, value: attempt },
      {
        field: 'collectionMethod' as const,
        value: 'charge_automatically' as const,
      },
      { field: 'providerTransactionId' as const, value: null },
    ];

    if (result.status === 'pending') {
      const recorded = await db.update('invoice', stillClaimed, {
        providerTransactionId: result.transactionId,
        updatedAt: now(),
      });

      if (!recorded) {
        logger.error(
          { invoiceId: invoice.id, transactionId: result.transactionId },
          'subscriptions: pending charge of an invoice that changed meanwhile',
        );
      }

      return 'pending';
    }

    if (result.status === 'error') {
      // the provider is down / misconfigured: not the customer's fault, so
      // no attempt is counted and nobody is notified – retry in an hour.
      // Without an answer (timeout, 5xx) the charge may have gone through:
      // its webhook gets the time of a lease first, so the invoice is not
      // charged twice
      await db.update('invoice', stillClaimed, {
        attemptCount: invoice.attemptCount,
        nextAttemptAt: addHours(
          now(),
          'notCharged' in result && result.notCharged ? 1 : CHARGE_LEASE_HOURS,
        ),
        lastError: result.error,
        updatedAt: now(),
      });
      logger.error(
        { invoiceId: invoice.id, error: result.error },
        'subscriptions: payment provider error, charge postponed',
      );
      return 'postponed';
    }

    await recordChargeFailure(claimed, result.error, events);
    await emit(events);

    return 'failed';
  }

  return {
    plans: options.plans,
    coupons,
    settings: {
      defaultPlanId: options.defaultPlanId,
      invoiceDueDays: dueDays,
      tax: options.tax ?? null,
    },
    getPlan: (planId: string) => plansById.get(planId) ?? null,
    getCoupon: (couponId: string) => couponsById.get(couponId) ?? null,
    nextPeriodAmount,
    /** The engine's clock (`options.now`). */
    now,
    upsertCustomer,
    getCustomer,
    findCustomers,
    getEntitlements,
    hasFeature,
    getLimit,
    getOverview,
    listInvoices,
    getInvoice,
    subscribe,
    previewPromotionCode,
    createPromotionCode,
    getPromotionCode,
    listPromotionCodes,
    deactivatePromotionCode,
    changePlan,
    cancel,
    resume,
    pause,
    updatePaymentMethod,
    switchToInvoice,
    payInvoice,
    markInvoicePaid,
    reconcileBankPayments,
    voidInvoice,
    refundInvoice,
    handleWebhook,
    applyProviderEvent,
    runDue,
  };
}

export type Subscriptions = ReturnType<typeof createSubscriptions>;
