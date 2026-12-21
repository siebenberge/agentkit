// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { memoryAdapter } from '../adapters/memory';
import type { AddressLookup } from '../address';
import { createShop } from '../engine';
import { createShopHandler } from '../http/handler';
import type { PaymentProvider } from '../provider';
import type { ShippingRate } from '../types';
import { createShopClient } from './client';
import {
  AddToCartButton,
  Cart,
  Checkout,
  OrderHistory,
  OrderStatus,
} from './components';
import { ShopProvider } from './shop-provider';
import { useCart, useOrder } from './use-cart';

async function setup(
  rates: ShippingRate[] = [
    { id: 'post', name: 'PostPac Economy', amount: 900 },
    { id: 'pickup', name: 'Abholung im Laden', amount: 0, pickup: true },
  ],
  addressLookup?: AddressLookup,
  options: { savePaymentMethod?: boolean } = {},
) {
  const visits: string[] = [];
  const modes: string[] = [];
  const state = { customer: null as { externalId: string } | null };
  const requests: string[] = [];
  /** Requests that fail like a lost connection. */
  const offline = { next: 0 };

  const provider: PaymentProvider = {
    id: 'fake',
    createHostedPayment: (params) => {
      modes.push(params.mode);
      return Promise.resolve({ url: 'https://pay.example/1', reference: 'gw' });
    },
    parseWebhook: () => Promise.resolve([]),
    chargeToken: () =>
      Promise.resolve({ status: 'succeeded', transactionId: 'charge' }),
  };

  const shop = createShop({
    database: memoryAdapter(),
    provider,
    shipping: { rates },
  });

  const product = await shop.createProduct({
    slug: 'kaffee',
    name: 'Kaffee',
    variants: [
      { sku: 'KAF', name: '500 g', price: 1_890, stock: 5, weightGrams: 500 },
    ],
  });

  await shop.createDiscount({ code: 'ZEHN', type: 'percent', value: 1000 });

  const handler = createShopHandler({
    shop,
    basePath: '/api/shop',
    identify: () => state.customer,
    orderUrl: (_request, order) => `https://shop.example/o/${order.id}`,
    addressLookup,
    savePaymentMethod: options.savePaymentMethod,
  });

  const client = createShopClient({
    baseUrl: '/api/shop',
    fetch: (input, init) => {
      requests.push(`${init?.method ?? 'GET'} ${requestUrl(input)}`);

      if (offline.next > 0) {
        offline.next -= 1;
        return Promise.reject(new TypeError('Failed to fetch'));
      }

      return handler(
        new Request(new URL(requestUrl(input), 'https://shop.example'), init),
      );
    },
  });

  const ui = (children: React.ReactNode) =>
    render(
      <ShopProvider
        client={client}
        locale="de"
        navigate={(url) => visits.push(url)}
      >
        {children}
      </ShopProvider>,
    );

  return {
    shop,
    client,
    ui,
    visits,
    modes,
    state,
    requests,
    offline,
    variantId: product.variants[0]!.id,
  };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe('shop components', () => {
  it('adds to the cart, changes quantities and applies a code', async () => {
    const { ui, variantId } = await setup();

    ui(
      <>
        <AddToCartButton variantId={variantId} />
        <Cart checkoutHref="/kasse" />
      </>,
    );

    expect(await screen.findByText('Dein Warenkorb ist leer.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'In den Warenkorb' }));

    expect(await screen.findByText('Kaffee')).toBeTruthy();
    expect(window.localStorage.getItem('shopkit-cart')).toHaveLength(32);

    // saved when the field is left, not on every key
    fireEvent.change(screen.getByLabelText('Menge'), {
      target: { value: '2' },
    });
    fireEvent.blur(screen.getByLabelText('Menge'));

    await waitFor(() =>
      expect(screen.getByText('Total').nextSibling?.textContent).toMatch(
        /37\.80/,
      ),
    );

    fireEvent.change(screen.getByLabelText('Rabattcode'), {
      target: { value: 'zehn' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Einlösen' }));

    expect(await screen.findByText('ZEHN')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByText('Total').nextSibling?.textContent).toMatch(
        /34\.02/,
      ),
    );

    expect(
      screen.getByRole('link', { name: 'Zur Kasse' }).getAttribute('href'),
    ).toBe('/kasse');
  });

  it('shows why a code does not work', async () => {
    const { ui, client, variantId } = await setup();
    const cart = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    window.localStorage.setItem('shopkit-cart', cart.token);
    ui(<Cart />);

    fireEvent.change(await screen.findByLabelText('Rabattcode'), {
      target: { value: 'FALSCH' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Einlösen' }));

    expect(
      await screen.findByText('Dieser Code ist ungültig oder abgelaufen.'),
    ).toBeTruthy();
  });

  it('checks out with pickup on invoice and goes to the order page', async () => {
    const { ui, client, variantId, visits, shop } = await setup();
    const cart = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    window.localStorage.setItem('shopkit-cart', cart.token);
    ui(<Checkout orderHref={({ orderId }) => `/bestellung/${orderId}`} />);

    fireEvent.change(await screen.findByLabelText('E-Mail'), {
      target: { value: 'anna@example.ch' },
    });
    fireEvent.click(screen.getByLabelText(/Abholung im Laden/));

    // pickup: no shipping address, the billing address is asked instead
    await waitFor(() => expect(screen.queryByText('Lieferadresse')).toBeNull());
    fireEvent.click(screen.getByLabelText(/^Rechnung/));

    // on invoice the billing address is complete
    const fill = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });

    fill('Vor- und Nachname', 'Anna Muster');
    fill('Strasse und Nr.', 'Weg 1');
    fill('PLZ', '3000');
    fill('Ort', 'Bern');
    fireEvent.click(
      screen.getByRole('button', { name: 'Kostenpflichtig bestellen' }),
    );

    await waitFor(() => expect(visits).toHaveLength(1));

    const orderId = visits[0]!.replace('/bestellung/', '');
    const order = await shop.getOrder(orderId);

    expect(order).toMatchObject({
      email: 'anna@example.ch',
      paymentMethod: 'invoice',
      shipping: { rateId: 'pickup', pickup: true },
      shippingAddress: null,
      billingAddress: expect.objectContaining({ name: 'Anna Muster' }),
    });
    expect(window.localStorage.getItem('shopkit-cart')).toBeNull();
  });

  it('asks only for the name on a pickup paid online', async () => {
    const { ui, client, variantId, visits } = await setup();
    let cart = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    cart = await client.updateDetails(cart.token, { shippingRateId: 'pickup' });
    window.localStorage.setItem('shopkit-cart', cart.token);
    ui(<Checkout orderHref={() => '/unused'} />);

    fireEvent.change(await screen.findByLabelText('E-Mail'), {
      target: { value: 'anna@example.ch' },
    });
    fireEvent.change(screen.getByLabelText('Vor- und Nachname'), {
      target: { value: 'Anna Muster' },
    });

    // the receipt is in the bag: no address unless an invoice is needed
    expect(screen.queryByLabelText('Strasse und Nr.')).toBeNull();
    fireEvent.click(
      screen.getByLabelText('Ich brauche eine Rechnung mit Adresse'),
    );
    expect(screen.getByLabelText('Strasse und Nr.')).toBeTruthy();
    expect(
      screen.getByLabelText<HTMLInputElement>('Vor- und Nachname').value,
    ).toBe('Anna Muster');
    fireEvent.click(
      screen.getByLabelText('Ich brauche eine Rechnung mit Adresse'),
    );
    expect(screen.queryByLabelText('Strasse und Nr.')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Jetzt bezahlen' }));

    await waitFor(() => expect(visits).toEqual(['https://pay.example/1']), {
      timeout: 5_000,
    });
    expect((await client.cart(cart.token)).billingAddress).toMatchObject({
      name: 'Anna Muster',
      line1: '',
    });
  });

  it('lets a signed-in customer save the payment method', async () => {
    const { ui, client, variantId, visits, modes, state } = await setup(
      undefined,
      undefined,
      { savePaymentMethod: true },
    );

    state.customer = { externalId: 'kunde-1' };
    let cart = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    cart = await client.updateDetails(cart.token, { shippingRateId: 'pickup' });
    window.localStorage.setItem('shopkit-cart', cart.token);
    ui(<Checkout orderHref={() => '/unused'} />);

    fireEvent.change(await screen.findByLabelText('E-Mail'), {
      target: { value: 'anna@example.ch' },
    });
    fireEvent.change(screen.getByLabelText('Vor- und Nachname'), {
      target: { value: 'Anna Muster' },
    });
    fireEvent.click(
      screen.getByLabelText('Zahlungsart für weitere Bestellungen speichern'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Jetzt bezahlen' }));

    await waitFor(() => expect(visits).toEqual(['https://pay.example/1']), {
      timeout: 5_000,
    });
    expect(modes).toEqual(['charge_and_save']);
  });

  it('offers no saving to guests', async () => {
    const { ui, client, variantId } = await setup(undefined, undefined, {
      savePaymentMethod: true,
    });
    let cart = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    cart = await client.updateDetails(cart.token, { shippingRateId: 'pickup' });
    window.localStorage.setItem('shopkit-cart', cart.token);
    ui(<Checkout orderHref={() => '/unused'} />);

    await screen.findByLabelText('E-Mail');
    expect(
      screen.queryByLabelText('Zahlungsart für weitere Bestellungen speichern'),
    ).toBeNull();
  });

  it('asks for the pickup day and time window', async () => {
    const { ui, client, variantId, visits, shop } = await setup([
      {
        id: 'laden',
        name: 'Abholung im Laden',
        amount: 0,
        pickup: true,
        schedule: { leadDays: 1, timeWindows: ['07:00–09:00', '16:00–18:00'] },
      },
    ]);
    const cart = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    window.localStorage.setItem('shopkit-cart', cart.token);
    ui(<Checkout orderHref={({ orderId }) => `/bestellung/${orderId}`} />);

    fireEvent.change(await screen.findByLabelText('E-Mail'), {
      target: { value: 'anna@example.ch' },
    });

    // the only rate is chosen by itself, then the day is asked
    const select = await screen.findByLabelText<HTMLSelectElement>('Abholtag');
    const submit = screen.getByRole<HTMLButtonElement>('button', {
      name: /bestellen|bezahlen/,
    });

    expect(submit.disabled).toBe(true);

    const day = select.options[2]!.value;

    expect(select.options[2]!.textContent).toMatch(
      /^\w+, \d{2}\.\d{2}\.\d{4}$/,
    );
    fireEvent.change(select, { target: { value: day } });
    fireEvent.click(await screen.findByLabelText('16:00–18:00'));
    await waitFor(() => expect(submit.disabled).toBe(false));

    fireEvent.click(screen.getByLabelText(/^Rechnung/));

    const fill = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });

    fill('Vor- und Nachname', 'Anna Muster');
    fill('Strasse und Nr.', 'Weg 1');
    fill('PLZ', '3000');
    fill('Ort', 'Bern');
    fireEvent.click(submit);

    await waitFor(() => expect(visits).toHaveLength(1));
    expect(
      await shop.getOrder(visits[0]!.replace('/bestellung/', '')),
    ).toMatchObject({ fulfillmentDate: day, fulfillmentWindow: '16:00–18:00' });
  });

  it('selects the only shipping rate by itself', async () => {
    const { ui, client, variantId } = await setup([
      { id: 'pickup', name: 'Abholung im Laden', amount: 0, pickup: true },
    ]);
    const cart = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    window.localStorage.setItem('shopkit-cart', cart.token);
    ui(<Checkout orderHref={() => '/unused'} />);

    await waitFor(() =>
      expect(
        screen.getByLabelText<HTMLInputElement>(/Abholung im Laden/).checked,
      ).toBe(true),
    );
    expect((await client.cart(cart.token)).shippingRateId).toBe('pickup');
  });

  it('sends online payments to the payment page', async () => {
    const { ui, client, variantId, visits } = await setup();
    let cart = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    cart = await client.updateDetails(cart.token, { shippingRateId: 'post' });
    window.localStorage.setItem('shopkit-cart', cart.token);
    ui(<Checkout orderHref={() => '/unused'} />);

    fireEvent.change(await screen.findByLabelText('E-Mail'), {
      target: { value: 'anna@example.ch' },
    });

    const fill = (label: string, value: string) =>
      fireEvent.change(screen.getAllByLabelText(label)[0]!, {
        target: { value },
      });

    fill('Vor- und Nachname', 'Anna Muster');
    fill('Strasse und Nr.', 'Weg 1');
    fill('PLZ', '3000');
    fill('Ort', 'Bern');
    fireEvent.click(screen.getByRole('button', { name: 'Jetzt bezahlen' }));

    // checkout + payment start run through the whole handler: slow CI
    await waitFor(() => expect(visits).toEqual(['https://pay.example/1']), {
      timeout: 5_000,
    });
  });

  it('takes a name alone as the shipping name, billing stays the same', async () => {
    const { ui, client, variantId } = await setup();
    let cart = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    // what the handler fills in for a signed-in customer without orders
    cart = await client.updateDetails(cart.token, {
      shippingRateId: 'post',
      billingAddress: {
        name: 'Anna Muster',
        line1: '',
        postalCode: '',
        city: '',
      },
    });
    window.localStorage.setItem('shopkit-cart', cart.token);
    ui(<Checkout orderHref={() => '/unused'} />);

    await waitFor(() =>
      expect(
        screen.getAllByLabelText<HTMLInputElement>('Vor- und Nachname')[0]!
          .value,
      ).toBe('Anna Muster'),
    );
    expect(
      screen.getByLabelText<HTMLInputElement>(
        'Rechnungsadresse wie Lieferadresse',
      ).checked,
    ).toBe(true);
    expect(screen.getAllByLabelText('Vor- und Nachname')).toHaveLength(1);
  });

  it('suggests and checks the shipping address', async () => {
    const checked: string[] = [];
    const lookup: AddressLookup = {
      localities: (query) =>
        Promise.resolve(
          query.startsWith('80')
            ? [{ postalCode: '8001', city: 'Zürich' }]
            : [],
        ),
      streets: () => Promise.resolve(['Bahnhofstrasse', 'Bahnhofplatz']),
      houseNumbers: () => Promise.resolve(['1', '12']),
      check: (address) => {
        checked.push(address.line1);

        return Promise.resolve(
          address.line1 === 'Bahnhofstrasse 12'
            ? { status: 'valid', address: null }
            : {
                status: 'corrected',
                address: { ...address, line1: 'Bahnhofstrasse 12' },
              },
        );
      },
    };
    const { ui, client, variantId, visits } = await setup(undefined, lookup);
    let cart = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    cart = await client.updateDetails(cart.token, { shippingRateId: 'post' });
    window.localStorage.setItem('shopkit-cart', cart.token);
    ui(<Checkout orderHref={() => '/unused'} />);

    fireEvent.change(await screen.findByLabelText('E-Mail'), {
      target: { value: 'anna@example.ch' },
    });

    const input = (label: string) =>
      screen.getAllByLabelText(label)[0] as HTMLInputElement;
    const options = (field: HTMLInputElement) =>
      [
        ...(document.getElementById(field.getAttribute('list')!)?.children ??
          []),
      ].map((option) => (option as HTMLOptionElement).value);

    fireEvent.change(input('Vor- und Nachname'), {
      target: { value: 'Anna Muster' },
    });

    // postcode → localities; choosing one fills postcode and city
    fireEvent.focus(input('PLZ'));
    fireEvent.change(input('PLZ'), { target: { value: '80' } });
    await waitFor(() => expect(options(input('PLZ'))).toEqual(['8001 Zürich']));
    fireEvent.change(input('PLZ'), { target: { value: '8001 Zürich' } });
    expect(input('PLZ').value).toBe('8001');
    expect(input('Ort').value).toBe('Zürich');

    // street, then its house numbers
    fireEvent.focus(input('Strasse und Nr.'));
    fireEvent.change(input('Strasse und Nr.'), {
      target: { value: 'Bahnhofst' },
    });
    await waitFor(() =>
      expect(options(input('Strasse und Nr.'))).toEqual([
        'Bahnhofstrasse',
        'Bahnhofplatz',
      ]),
    );
    fireEvent.change(input('Strasse und Nr.'), {
      target: { value: 'Bahnhofstrasse 1' },
    });
    await waitFor(() =>
      expect(options(input('Strasse und Nr.'))).toEqual([
        'Bahnhofstrasse 1',
        'Bahnhofstrasse 12',
      ]),
    );

    // the check suggests the official address before the order
    fireEvent.click(screen.getByRole('button', { name: 'Jetzt bezahlen' }));
    expect(await screen.findByText('Meintest du diese Adresse?')).toBeTruthy();
    expect(visits).toEqual([]);

    fireEvent.click(
      screen.getByRole('button', { name: 'Vorschlag übernehmen' }),
    );
    expect(input('Strasse und Nr.').value).toBe('Bahnhofstrasse 12');

    fireEvent.click(screen.getByRole('button', { name: 'Jetzt bezahlen' }));
    await waitFor(() => expect(visits).toEqual(['https://pay.example/1']), {
      timeout: 5_000,
    });
    // the accepted suggestion is not checked again
    expect(checked).toEqual(['Bahnhofstrasse 1']);
  });

  it('turns suggestions and the address check off one by one', async () => {
    const calls: string[] = [];
    const lookup: AddressLookup = {
      localities: () => {
        calls.push('localities');
        return Promise.resolve([{ postalCode: '8001', city: 'Zürich' }]);
      },
      streets: () => Promise.resolve([]),
      houseNumbers: () => Promise.resolve([]),
      check: () => {
        calls.push('check');
        return Promise.resolve({ status: 'invalid', address: null });
      },
    };
    const { ui, client, variantId, visits } = await setup(undefined, lookup);
    let cart = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    cart = await client.updateDetails(cart.token, { shippingRateId: 'post' });
    window.localStorage.setItem('shopkit-cart', cart.token);
    ui(
      <Checkout
        orderHref={() => '/unused'}
        addressSuggestions={false}
        addressCheck={false}
      />,
    );

    fireEvent.change(await screen.findByLabelText('E-Mail'), {
      target: { value: 'anna@example.ch' },
    });

    const fill = (label: string, value: string) =>
      fireEvent.change(screen.getAllByLabelText(label)[0]!, {
        target: { value },
      });

    fill('Vor- und Nachname', 'Anna Muster');
    fill('Strasse und Nr.', 'Weg 1');
    fireEvent.focus(screen.getAllByLabelText('PLZ')[0]!);
    fill('PLZ', '80');
    expect(screen.getAllByLabelText('PLZ')[0]!.getAttribute('list')).toBeNull();
    fill('PLZ', '8001');
    fill('Ort', 'Zürich');
    fireEvent.click(screen.getByRole('button', { name: 'Jetzt bezahlen' }));

    await waitFor(() => expect(visits).toEqual(['https://pay.example/1']), {
      timeout: 5_000,
    });
    expect(calls).toEqual([]);
  });

  it('shows an order and the customer’s history', async () => {
    const { ui, client, variantId, state } = await setup();

    state.customer = { externalId: 'user_1' };

    let cart = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    cart = await client.updateDetails(cart.token, {
      email: 'anna@example.ch',
      billingAddress: {
        name: 'Anna Muster',
        line1: 'Weg 1',
        postalCode: '3000',
        city: 'Bern',
        country: 'CH',
      },
      shippingRateId: 'pickup',
    });

    const placed = await client.checkout(cart.token, {
      paymentMethod: 'invoice',
    });
    const order = await client.order(placed.orderId, placed.accessToken);

    ui(
      <>
        <OrderStatus orderId={placed.orderId} token={placed.accessToken} />
        <OrderHistory orderHref={(id) => `/konto/bestellungen/${id}`} />
      </>,
    );

    expect(await screen.findByText(`Bestellung ${order.number}`)).toBeTruthy();
    expect(
      await screen.findByText('Vielen Dank für deine Bestellung!'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Jetzt bezahlen' })).toBeTruthy();
    expect(
      (await screen.findByRole('link', { name: order.number })).getAttribute(
        'href',
      ),
    ).toBe(`/konto/bestellungen/${placed.orderId}`);
  });

  it('saves a quantity once, when the field is left or on Enter', async () => {
    const { ui, client, variantId, requests } = await setup();
    const { token } = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    window.localStorage.setItem('shopkit-cart', token);
    ui(<Cart />);

    const field = await screen.findByLabelText<HTMLInputElement>('Menge');

    requests.length = 0;
    // emptied to type a new number: the line stays
    fireEvent.change(field, { target: { value: '' } });
    expect(field.value).toBe('');
    fireEvent.change(field, { target: { value: '3' } });
    expect(requests).toEqual([]);
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(async () =>
      expect((await client.cart(token)).itemCount).toBe(3),
    );
    expect(requests.filter((call) => !call.startsWith('GET'))).toHaveLength(1);

    // left empty: back to the saved quantity
    await waitFor(() => expect(field.disabled).toBe(false));
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.blur(field);
    expect(field.value).toBe('3');
  });

  it('adds to the stored cart, and creates only one', async () => {
    const { client, variantId } = await setup();
    const stored = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    // added before the stored cart has loaded
    window.localStorage.setItem('shopkit-cart', stored.token);

    const first = renderHook(() => useCart(client));

    expect((await first.result.current.add(variantId)).token).toBe(
      stored.token,
    );
    expect((await client.cart(stored.token)).itemCount).toBe(2);
    first.unmount();

    // two at once without a cart
    window.localStorage.clear();

    const second = renderHook(() => useCart(client));
    const carts = await Promise.all([
      second.result.current.add(variantId),
      second.result.current.add(variantId),
    ]);

    expect(carts[0].token).toBe(carts[1].token);
    expect((await client.cart(carts[0].token)).itemCount).toBe(2);
  });

  it('shows the new total instead of ordering at another price', async () => {
    const { ui, shop, client, variantId, visits } = await setup();
    let cart = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    cart = await client.updateDetails(cart.token, {
      email: 'anna@example.ch',
      billingAddress: {
        name: 'Anna Muster',
        line1: '',
        postalCode: '',
        city: '',
      },
      shippingRateId: 'pickup',
    });
    window.localStorage.setItem('shopkit-cart', cart.token);
    ui(<Checkout orderHref={() => '/unused'} />);

    const pay = await screen.findByRole('button', { name: 'Jetzt bezahlen' });

    await shop.updateVariant(variantId, { price: 2_190 });
    fireEvent.click(pay);

    await waitFor(() =>
      expect(screen.getByText('Total').nextSibling?.textContent).toMatch(
        /21\.90/,
      ),
    );
    expect(visits).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Jetzt bezahlen' }));
    await waitFor(() => expect(visits).toEqual(['https://pay.example/1']));
  });

  it('keeps asking for the payment after a lost connection', async () => {
    const { shop, client, variantId, offline } = await setup();
    let cart = await client.addItem(
      (await client.createCart()).token,
      variantId,
    );

    cart = await client.updateDetails(cart.token, {
      email: 'anna@example.ch',
      billingAddress: {
        name: 'Anna Muster',
        line1: '',
        postalCode: '',
        city: '',
      },
      shippingRateId: 'pickup',
    });

    const placed = await client.checkout(cart.token, {
      paymentMethod: 'online',
    });

    vi.useFakeTimers();
    try {
      const { result } = renderHook(() =>
        useOrder(client, placed.orderId, {
          token: placed.accessToken,
          awaitPayment: true,
        }),
      );

      await vi.waitFor(() =>
        expect(result.current.order?.status).toBe('pending'),
      );
      offline.next = 1;
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(result.current.error).not.toBeNull());

      await shop.markPaid({ orderId: placed.orderId });
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() =>
        expect(result.current.order?.status).toBe('confirmed'),
      );
      expect(result.current.error).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

function requestUrl(input: RequestInfo | URL) {
  return typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
}
