import { describe, expect, it } from 'vitest';

import { zahlsProvider } from './zahls';

type Route = { status: number; body: unknown };

/** fetch stub: answers by "METHOD path" and records the calls. */
function fakeFetch(routes: Record<string, Route | Error>) {
  const calls: { key: string; body: unknown }[] = [];

  const fetchImpl = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    const key = `${init?.method ?? 'GET'} ${url.pathname}`;

    calls.push({
      key,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });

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
  return new Request('https://shop.example/api/shop/webhook', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

const known = { isKnownReference: () => Promise.resolve(true) };

describe('zahlsProvider (shop)', () => {
  it('creates a one-off payment page without tokenizing', async () => {
    const { fetch, calls } = fakeFetch({
      'POST /v1.0/Gateway/': {
        status: 200,
        body: { status: 'success', data: [{ id: 5, link: 'https://pay/5' }] },
      },
    });
    const provider = zahlsProvider({
      instance: 'acme',
      apiKey: 'k',
      paymentMethods: ['twint'],
      fetch,
    });

    const page = await provider.createHostedPayment({
      mode: 'charge',
      referenceId: 'so_1_1',
      amount: 15_900,
      currency: 'chf',
      purpose: 'Bestellung 261015-ABCDE',
      customer: { email: 'anna@example.ch', name: 'Anna Maria Muster' },
      successUrl: 'https://shop/ok',
      cancelUrl: 'https://shop/cancel',
      failedUrl: 'https://shop/failed',
    });

    expect(page).toEqual({ url: 'https://pay/5', reference: '5' });
    expect(calls[0]?.body).toMatchObject({
      amount: 15_900,
      currency: 'CHF',
      referenceId: 'so_1_1',
      preAuthorization: false,
      pm: ['twint'],
      fields: {
        forename: { value: 'Anna' },
        surname: { value: 'Maria Muster' },
      },
    });
  });

  it('ignores webhooks with unknown references without calling zahls', async () => {
    const { fetch, calls } = fakeFetch({});
    const provider = zahlsProvider({ instance: 'acme', apiKey: 'k', fetch });

    const events = await provider.parseWebhook(
      webhook({ transaction: { id: 77, referenceId: 'ck_x' } }),
      { isKnownReference: () => Promise.resolve(false) },
    );

    expect(events).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('verifies the transaction with the API', async () => {
    const { fetch } = fakeFetch({
      'GET /v1.0/Transaction/77/': {
        status: 200,
        body: transaction({
          status: 'confirmed',
          referenceId: 'so_1_1',
          invoice: { totalAmount: 15_900, currencyAlpha3: 'CHF' },
        }),
      },
    });
    const provider = zahlsProvider({ instance: 'acme', apiKey: 'k', fetch });

    const events = await provider.parseWebhook(
      webhook({ transaction: { id: 77, invoice: { referenceId: 'so_1_1' } } }),
      known,
    );

    expect(events).toEqual([
      {
        type: 'payment.succeeded',
        referenceId: 'so_1_1',
        transactionId: '77',
        amount: 15_900,
        currency: 'CHF',
      },
    ]);
  });

  it('rejects a webhook whose transaction belongs to another reference', async () => {
    const { fetch } = fakeFetch({
      'GET /v1.0/Transaction/77/': {
        status: 200,
        body: transaction({ status: 'confirmed', referenceId: 'so_other_1' }),
      },
    });
    const provider = zahlsProvider({ instance: 'acme', apiKey: 'k', fetch });

    await expect(
      provider.parseWebhook(
        webhook({ transaction: { id: 77, referenceId: 'so_1_1' } }),
        known,
      ),
    ).rejects.toMatchObject({ code: 'WEBHOOK_INVALID' });
  });

  it('throws a plain error while zahls is unreachable (retry)', async () => {
    const { fetch } = fakeFetch({
      'GET /v1.0/Transaction/77/': { status: 503, body: { status: 'error' } },
    });
    const provider = zahlsProvider({ instance: 'acme', apiKey: 'k', fetch });

    const error: unknown = await provider
      .parseWebhook(
        webhook({ transaction: { id: 77, referenceId: 'so_1_1' } }),
        known,
      )
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).toBeUndefined();
  });

  it('maps declined payments to payment.failed', async () => {
    const { fetch } = fakeFetch({
      'GET /v1.0/Transaction/77/': {
        status: 200,
        body: transaction({ status: 'declined', referenceId: 'so_1_1' }),
      },
    });
    const provider = zahlsProvider({ instance: 'acme', apiKey: 'k', fetch });

    const events = await provider.parseWebhook(
      webhook({ transaction: { id: 77, referenceId: 'so_1_1' } }),
      known,
    );

    expect(events).toEqual([
      {
        type: 'payment.failed',
        referenceId: 'so_1_1',
        transactionId: '77',
        error: 'Payment declined',
      },
    ]);
  });
  it('tokenizes on a charge_and_save page', async () => {
    const { fetch, calls } = fakeFetch({
      'POST /v1.0/Gateway/': {
        status: 200,
        body: { status: 'success', data: [{ id: 6, link: 'https://pay/6' }] },
      },
    });
    const provider = zahlsProvider({ instance: 'acme', apiKey: 'k', fetch });

    await provider.createHostedPayment({
      mode: 'charge_and_save',
      referenceId: 'so_1_1',
      amount: 3_900,
      currency: 'CHF',
      purpose: 'Bestellung 261015-ABCDE',
      customer: { email: 'anna@example.ch', name: 'Anna Muster' },
      successUrl: 'https://shop/ok',
      cancelUrl: 'https://shop/cancel',
      failedUrl: 'https://shop/failed',
    });

    expect(calls[0]?.body).toMatchObject({
      amount: 3_900,
      preAuthorization: true,
      chargeOnAuthorization: true,
    });
  });

  it('turns an authorized transaction into a saved payment method', async () => {
    const { fetch } = fakeFetch({
      'GET /v1.0/Transaction/77/': {
        status: 200,
        body: transaction({
          status: 'authorized',
          referenceId: 'so_1_1',
          payment: {
            wallet: 'TWINT',
            cardNumber: null,
            expiry: null,
          },
        }),
      },
    });
    const provider = zahlsProvider({ instance: 'acme', apiKey: 'k', fetch });

    const [event] = await provider.parseWebhook(
      webhook({ transaction: { id: 77, referenceId: 'so_1_1' } }),
      known,
    );

    expect(event).toEqual({
      type: 'payment_method.saved',
      referenceId: 'so_1_1',
      token: '77',
      details: { brand: 'TWINT', last4: null, expiry: null },
    });
  });

  it('charges a saved payment method and classifies the result', async () => {
    const charge = (route: Route | Error) => {
      const stub = fakeFetch({ 'POST /v1.0/Transaction/tok/': route });

      return zahlsProvider({ instance: 'acme', apiKey: 'k', fetch: stub.fetch })
        .chargeToken!({
        token: 'tok',
        amount: 3_900,
        currency: 'CHF',
        referenceId: 'so_1_2',
        purpose: 'Bestellung 261015-ABCDE',
      }).then((result) => ({ result, body: stub.calls[0]?.body }));
    };

    expect(
      await charge({ status: 200, body: transaction({ status: 'confirmed' }) }),
    ).toEqual({
      result: { status: 'succeeded', transactionId: '77' },
      body: {
        amount: 3_900,
        referenceId: 'so_1_2',
        purpose: 'Bestellung 261015-ABCDE',
      },
    });
    expect(
      (await charge({ status: 200, body: transaction({ status: 'waiting' }) }))
        .result,
    ).toEqual({ status: 'pending', transactionId: '77' });
    expect(
      (
        await charge({
          status: 400,
          body: { status: 'error', message: 'token expired' },
        })
      ).result,
    ).toMatchObject({ status: 'failed', retryable: false });
    // a refused request (amount, reference …): the token stays usable
    expect(
      (
        await charge({
          status: 422,
          body: { status: 'error', message: 'amount too small' },
        })
      ).result,
    ).toMatchObject({ status: 'failed', retryable: true });
    // wrong key or rate limit: refused, nothing charged
    expect(
      (await charge({ status: 401, body: { status: 'error', message: 'key' } }))
        .result,
    ).toMatchObject({ status: 'error', notCharged: true });
    // success status without a readable answer: may have been charged
    expect(
      (await charge({ status: 200, body: { status: 'success', data: [] } }))
        .result,
    ).toEqual({ status: 'error', error: 'HTTP 200' });
    // no connection at all: never sent
    expect(
      (
        await charge(
          Object.assign(new TypeError('fetch failed'), {
            cause: { code: 'ECONNREFUSED' },
          }),
        )
      ).result,
    ).toMatchObject({ status: 'error', notCharged: true });
    expect((await charge(new Error('ECONNRESET'))).result).toMatchObject({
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
    expect(stub.calls[0]?.body).toEqual({ amount: 1_500 });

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
      fetch,
    });
    const page = {
      mode: 'charge' as const,
      referenceId: 'so_1_1',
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

    expect(calls[0]!.body).toMatchObject({ validity: 1440 });
    expect(calls[1]!.body).not.toHaveProperty('validity');

    await provider.cancelHostedPayment!('5');
    // gone already
    await provider.cancelHostedPayment!('6');
    await expect(provider.cancelHostedPayment!('7')).rejects.toThrow();
    expect(calls.filter(({ key }) => key.startsWith('DELETE'))).toHaveLength(3);
  });

  it('reports refunds and chargebacks made at zahls', async () => {
    const parse = (fields: Record<string, unknown>) => {
      const { fetch } = fakeFetch({
        'GET /v1.0/Transaction/77/': {
          status: 200,
          body: transaction({
            referenceId: 'so_1_1',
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
        webhook({ transaction: { id: 77, referenceId: 'so_1_1' } }),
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
        referenceId: 'so_1_1',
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
      provider.chargeToken!({
        token: 't',
        amount: 100,
        currency: 'CHF',
        referenceId: 'so_1_1',
        purpose: 'Test',
      }),
    ).resolves.toMatchObject({ status: 'error', notCharged: false });
  });
});
