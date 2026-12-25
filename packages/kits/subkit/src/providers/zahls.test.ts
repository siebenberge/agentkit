import { describe, expect, it } from 'vitest';

import { SubscriptionError, isSubscriptionError } from '../errors';
import { zahlsProvider } from './zahls';

type Route = { status: number; body: unknown };

/** fetch stub: answers by "METHOD path" and records the calls. */
function fakeFetch(routes: Record<string, Route | Error>) {
  const calls: string[] = [];

  const fetchImpl = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    const key = `${init?.method ?? 'GET'} ${url.pathname}`;
    calls.push(key);

    const route = routes[key];

    if (!route) return Promise.reject(new Error(`unexpected ${key}`));
    if (route instanceof Error) return Promise.reject(route);

    return Promise.resolve(
      new Response(JSON.stringify(route.body), { status: route.status }),
    );
  };

  return { fetch: fetchImpl, calls };
}

const transaction = (fields: Record<string, unknown>) => ({
  status: 'success',
  data: [{ id: 77, ...fields }],
});

function webhook(body: unknown) {
  return new Request('https://app.example/api/billing/webhook', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

const known = { isKnownReference: () => Promise.resolve(true) };

describe('zahlsProvider', () => {
  it('ignores webhooks with unknown references without calling zahls', async () => {
    const { fetch, calls } = fakeFetch({});
    const provider = zahlsProvider({ instance: 'acme', apiKey: 'k', fetch });

    const events = await provider.parseWebhook(
      webhook({ transaction: { id: 77, invoice: { referenceId: 'ck_x' } } }),
      { isKnownReference: () => Promise.resolve(false) },
    );

    expect(events).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('does not call zahls when the rate limit refuses the reference', async () => {
    const { fetch, calls } = fakeFetch({});
    const provider = zahlsProvider({ instance: 'acme', apiKey: 'k', fetch });

    await expect(
      provider.parseWebhook(
        webhook({ transaction: { id: 77, invoice: { referenceId: 'ck_x' } } }),
        {
          isKnownReference: () =>
            Promise.reject(
              new SubscriptionError('RATE_LIMITED', 'too many', 60),
            ),
        },
      ),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(calls).toEqual([]);
  });

  it('verifies the transaction with the API and maps it to events', async () => {
    const { fetch } = fakeFetch({
      'GET /v1.0/Transaction/77/': {
        status: 200,
        body: transaction({
          status: 'confirmed',
          referenceId: 'ck_1',
          invoice: { totalAmount: 1900, currencyAlpha3: 'CHF' },
        }),
      },
    });
    const provider = zahlsProvider({ instance: 'acme', apiKey: 'k', fetch });

    const events = await provider.parseWebhook(
      webhook({ transaction: { id: 77, invoice: { referenceId: 'ck_1' } } }),
      known,
    );

    expect(events).toEqual([
      {
        type: 'payment.succeeded',
        referenceId: 'ck_1',
        transactionId: '77',
        amount: 1900,
        currency: 'CHF',
      },
    ]);
  });

  it('turns an authorized transaction into a saved payment method', async () => {
    const { fetch } = fakeFetch({
      'GET /v1.0/Transaction/77/': {
        status: 200,
        body: transaction({
          status: 'authorized',
          referenceId: 'ck_1',
          payment: {
            brand: 'visa',
            cardNumber: '4242 42•• •••• 4242',
            expiry: '12/30',
          },
        }),
      },
    });
    const provider = zahlsProvider({ instance: 'acme', apiKey: 'k', fetch });

    const [event] = await provider.parseWebhook(
      webhook({ transaction: { id: 77, referenceId: 'ck_1' } }),
      known,
    );

    expect(event).toEqual({
      type: 'payment_method.saved',
      referenceId: 'ck_1',
      token: '77',
      details: { brand: 'visa', last4: '4242', expiry: '12/30' },
    });
  });

  it('rejects a transaction that belongs to another reference', async () => {
    const { fetch } = fakeFetch({
      'GET /v1.0/Transaction/77/': {
        status: 200,
        body: transaction({ status: 'confirmed', referenceId: 'ck_other' }),
      },
    });
    const provider = zahlsProvider({ instance: 'acme', apiKey: 'k', fetch });

    const error = await provider
      .parseWebhook(
        webhook({ transaction: { id: 77, referenceId: 'ck_1' } }),
        known,
      )
      .catch((cause: unknown) => cause);

    expect(isSubscriptionError(error) && error.code).toBe('WEBHOOK_INVALID');
  });

  it('rejects unknown transactions but lets outages be retried', async () => {
    const notFound = zahlsProvider({
      instance: 'acme',
      apiKey: 'k',
      fetch: fakeFetch({
        'GET /v1.0/Transaction/77/': {
          status: 404,
          body: { status: 'error', message: 'not found' },
        },
      }).fetch,
    });

    const rejected = await notFound
      .parseWebhook(
        webhook({ transaction: { id: 77, referenceId: 'ck_1' } }),
        known,
      )
      .catch((cause: unknown) => cause);

    expect(isSubscriptionError(rejected) && rejected.code).toBe(
      'WEBHOOK_INVALID',
    );

    const down = zahlsProvider({
      instance: 'acme',
      apiKey: 'k',
      fetch: fakeFetch({
        'GET /v1.0/Transaction/77/': { status: 503, body: { status: 'error' } },
      }).fetch,
    });

    const outage = await down
      .parseWebhook(
        webhook({ transaction: { id: 77, referenceId: 'ck_1' } }),
        known,
      )
      .catch((cause: unknown) => cause);

    // not a WEBHOOK_INVALID → the engine answers 500 and zahls retries
    expect(outage).toBeInstanceOf(Error);
    expect(isSubscriptionError(outage)).toBe(false);
  });

  it('reports the status of a pending charge', async () => {
    const status = (route: Route) =>
      zahlsProvider({
        instance: 'acme',
        apiKey: 'k',
        fetch: fakeFetch({ 'GET /v1.0/Transaction/77/': route }).fetch,
      }).getTransactionStatus!('77');

    expect(
      await status({ status: 200, body: transaction({ status: 'confirmed' }) }),
    ).toBe('succeeded');
    expect(
      await status({ status: 200, body: transaction({ status: 'waiting' }) }),
    ).toBe('pending');
    // unknown to zahls: the engine charges the token again
    expect(await status({ status: 404, body: { status: 'error' } })).toBe(
      'failed',
    );
    // outage: thrown, the engine postpones
    await expect(
      status({ status: 503, body: { status: 'error' } }),
    ).rejects.toBeInstanceOf(Error);
  });

  it('classifies charge results', async () => {
    const charge = (route: Route | Error) =>
      zahlsProvider({
        instance: 'acme',
        apiKey: 'k',
        fetch: fakeFetch({ 'POST /v1.0/Transaction/tok/': route }).fetch,
      }).chargeToken({
        token: 'tok',
        amount: 1900,
        currency: 'CHF',
        referenceId: 'in_1_1',
        purpose: 'test',
      });

    expect(
      await charge({ status: 200, body: transaction({ status: 'confirmed' }) }),
    ).toEqual({ status: 'succeeded', transactionId: '77' });

    expect(
      await charge({ status: 200, body: transaction({ status: 'declined' }) }),
    ).toMatchObject({ status: 'failed', retryable: true });

    expect(
      await charge({
        status: 400,
        body: { status: 'error', message: 'token expired' },
      }),
    ).toMatchObject({ status: 'failed', retryable: false });

    // success status without a readable answer: may have been charged
    expect(
      await charge({ status: 200, body: { status: 'success', data: [] } }),
    ).toEqual({ status: 'error', error: 'HTTP 200' });

    // a refused request (amount, reference …): the token stays usable
    expect(
      await charge({
        status: 422,
        body: { status: 'error', message: 'amount too small' },
      }),
    ).toMatchObject({ status: 'failed', retryable: true });

    // wrong API key, outage, rate limit, network: not the customer's fault
    for (const status of [401, 403, 429, 502]) {
      expect(await charge({ status, body: { status: 'error' } })).toMatchObject(
        {
          status: 'error',
        },
      );
    }

    expect(await charge(new Error('ECONNRESET'))).toMatchObject({
      status: 'error',
    });
  });

  it('refunds a payment through the API', async () => {
    const stub = fakeFetch({
      'POST /v1.0/Transaction/77/refund/': {
        status: 200,
        body: { status: 'success', data: [{ id: 91, status: 'refunded' }] },
      },
      'POST /v1.0/Transaction/78/refund/': {
        status: 400,
        body: { status: 'error', message: 'Amount too high' },
      },
      'POST /v1.0/Transaction/79/refund/': {
        status: 502,
        body: { status: 'error', message: 'Bad gateway' },
      },
    });
    const provider = zahlsProvider({
      instance: 'acme',
      apiKey: 'k',
      fetch: stub.fetch,
    });

    expect(
      await provider.refund!({
        transactionId: '77',
        amount: 1_500,
        currency: 'CHF',
        reason: null,
      }),
    ).toEqual({ refundId: '91' });
    expect(stub.calls).toEqual(['POST /v1.0/Transaction/77/refund/']);

    await expect(
      provider.refund!({
        transactionId: '78',
        amount: 99_999,
        currency: 'CHF',
        reason: null,
      }),
    ).rejects.toThrow('Amount too high');
    await expect(
      provider.refund!({
        transactionId: '78',
        amount: 99_999,
        currency: 'CHF',
        reason: null,
      }),
    ).rejects.toMatchObject({ outcomeUnknown: false });

    // a 5xx may come after zahls paid it back
    await expect(
      provider.refund!({
        transactionId: '79',
        amount: 1_500,
        currency: 'CHF',
        reason: null,
      }),
    ).rejects.toMatchObject({ outcomeUnknown: true });
  });

  it('reports a refund with an unreadable success as unclear', async () => {
    const refund = (response: Response) =>
      zahlsProvider({
        instance: 'acme',
        apiKey: 'k',
        fetch: () => Promise.resolve(response),
      }).refund!({
        transactionId: '77',
        amount: 1_500,
        currency: 'CHF',
        reason: null,
      });

    // zahls may have paid it back
    await expect(
      refund(new Response('<html>', { status: 200 })),
    ).rejects.toMatchObject({ outcomeUnknown: true });

    // clear refusals
    await expect(
      refund(new Response('<html>', { status: 404 })),
    ).rejects.toMatchObject({ outcomeUnknown: false });
    await expect(
      refund(
        new Response(JSON.stringify({ status: 'error', message: 'too much' }), {
          status: 200,
        }),
      ),
    ).rejects.toMatchObject({ outcomeUnknown: false });
  });

  it('rejects bodies that are no notification', async () => {
    const { fetch, calls } = fakeFetch({});
    const provider = zahlsProvider({ instance: 'acme', apiKey: 'k', fetch });

    for (const body of [null, 'text', 5]) {
      await expect(
        provider.parseWebhook(webhook(body), known),
      ).rejects.toMatchObject({ code: 'WEBHOOK_INVALID' });
    }

    await expect(
      provider.parseWebhook(
        webhook({ transaction: { id: 1, referenceId: 5 } }),
        known,
      ),
    ).resolves.toEqual([]);
    expect(calls).toEqual([]);
  });

  it('lets payment pages expire and deletes them', async () => {
    const bodies: Record<string, unknown>[] = [];
    const { fetch, calls } = fakeFetch({
      'POST /v1.0/Gateway/': {
        status: 200,
        body: { status: 'success', data: [{ id: 5, link: 'https://pay/5' }] },
      },
      'DELETE /v1.0/Gateway/5/': { status: 200, body: { status: 'success' } },
      'DELETE /v1.0/Gateway/6/': { status: 404, body: { status: 'error' } },
      'DELETE /v1.0/Gateway/7/': { status: 500, body: { status: 'error' } },
    });
    const provider = zahlsProvider({
      instance: 'acme',
      apiKey: 'k',
      fetch: (input, init) => {
        if (init?.body) {
          bodies.push(
            JSON.parse(init.body as string) as Record<string, unknown>,
          );
        }
        return fetch(input, init);
      },
    });
    const page = {
      mode: 'charge' as const,
      referenceId: 'in_1_link',
      amount: 100,
      currency: 'CHF',
      purpose: 'Test',
      customer: { email: 'a@b.ch', name: 'A B' },
      successUrl: 'https://app/ok',
      cancelUrl: 'https://app/no',
      failedUrl: 'https://app/no',
    };

    await provider.createHostedPayment({ ...page, expiresInMinutes: 1440 });
    await provider.createHostedPayment(page);

    expect(bodies[0]).toMatchObject({ validity: 1440 });
    expect(bodies[1]).not.toHaveProperty('validity');

    await provider.cancelHostedPayment!('5');
    // gone already
    await provider.cancelHostedPayment!('6');
    await expect(provider.cancelHostedPayment!('7')).rejects.toThrow();
    expect(calls.filter((call) => call.startsWith('DELETE'))).toHaveLength(3);
  });

  it('reports refunds and chargebacks made at zahls', async () => {
    const parse = (fields: Record<string, unknown>) => {
      const { fetch } = fakeFetch({
        'GET /v1.0/Transaction/77/': {
          status: 200,
          body: transaction({
            referenceId: 'in_1_link',
            invoice: { currencyAlpha3: 'CHF', totalAmount: 1000 },
            ...fields,
          }),
        },
      });

      return zahlsProvider({
        instance: 'acme',
        apiKey: 'k',
        fetch,
      }).parseWebhook(
        webhook({ transaction: { id: 77, referenceId: 'in_1_link' } }),
        known,
      );
    };

    expect(
      await parse({
        status: 'partially-refunded',
        amount: -400,
        originalTransactionId: 70,
      }),
    ).toEqual([
      {
        type: 'payment.refunded',
        referenceId: 'in_1_link',
        transactionId: '70',
        refundId: '77',
        amount: 400,
        currency: 'CHF',
        chargeback: false,
      },
    ]);
    expect(await parse({ status: 'chargeback', amount: 1000 })).toMatchObject([
      { transactionId: '77', amount: 1000, chargeback: true },
    ]);
    // unknown amount: nothing is guessed
    expect(await parse({ status: 'refunded' })).toEqual([]);
    expect(await parse({ status: 'refund_pending', amount: 1 })).toEqual([]);
  });

  it('gives up on a request without an answer: the outcome is unknown', async () => {
    const provider = zahlsProvider({
      instance: 'acme',
      apiKey: 'k',
      timeoutMs: 10,
      fetch: (_, init) =>
        new Promise((_, reject) => {
          init!.signal!.addEventListener('abort', () =>
            reject(init!.signal!.reason as Error),
          );
        }),
    });

    await expect(
      provider.chargeToken({
        token: 't',
        amount: 100,
        currency: 'CHF',
        referenceId: 'in_1_1',
        purpose: 'Test',
      }),
    ).resolves.toMatchObject({ status: 'error', notCharged: false });
  });
});
