import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { startServer } from '../src/app.ts';
import { newUser, testConfig, type App } from './helpers.ts';

const restaurantsData: any[] = JSON.parse(readFileSync(new URL('../data/restaurants.json', import.meta.url), 'utf8'));
const dishesData: any[] = JSON.parse(readFileSync(new URL('../data/dishes.json', import.meta.url), 'utf8'));
const restaurantById = new Map(restaurantsData.map((r) => [r.id, r]));

let app: App;
before(async () => { app = await startServer(testConfig()); });
after(() => app.close());

const firstDish = (pred: (d: any, r: any) => boolean) =>
  dishesData
    .filter((d) => pred(d, restaurantById.get(d.restaurant_id)))
    .sort((a, b) => a.id.localeCompare(b.id))[0].id;

describe('MCP contract', () => {
  test('rejects a missing or wrong token', async () => {
    for (const authorization of ['', 'Bearer nope']) {
      const res = await fetch(`${app.url}/mcp`, { method: 'POST', headers: { authorization } });
      assert.equal(res.status, 401);
    }
  });

  test('exposes exactly the eight tools, each with input and output schemas', async () => {
    const u = await newUser(app);
    const tools = await u.mcp.list() as any[];
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      'add_to_cart', 'cancel_order', 'get_menu', 'place_order', 'preview_order',
      'search_restaurants', 'track_order', 'view_cart',
    ]);
    for (const t of tools) assert.ok(t.inputSchema && t.outputSchema, t.name);
  });
});

describe('confirmation flow', () => {
  test('place_order needs a real, fresh, unused id that belongs to the caller', async () => {
    const [a, b] = [await newUser(app), await newUser(app)];
    assert.ok((await a.mcp.call('add_to_cart', { dish_id: 'D0001' })).ok);
    assert.equal((await a.mcp.call('place_order', { confirmation_id: 'cnf_forged' })).error?.code, 'INVALID_CONFIRMATION');
    const { confirmation_id } = (await a.mcp.call('preview_order', {})).data;
    await b.mcp.call('add_to_cart', { dish_id: 'D0001' });
    assert.equal((await b.mcp.call('place_order', { confirmation_id })).error?.code, 'INVALID_CONFIRMATION');
    assert.equal((await a.mcp.call('place_order', { confirmation_id })).data.status, 'PLACED');
    await a.mcp.call('add_to_cart', { dish_id: 'D0001' });
    assert.equal((await a.mcp.call('place_order', { confirmation_id })).error?.code, 'INVALID_CONFIRMATION');
  });

  test('a changed cart or an expired id cannot be used', async () => {
    const u = await newUser(app);
    await u.mcp.call('add_to_cart', { dish_id: 'D0001' });
    const stale = (await u.mcp.call('preview_order', {})).data.confirmation_id;
    await u.mcp.call('add_to_cart', { dish_id: 'D0001' });
    assert.equal((await u.mcp.call('place_order', { confirmation_id: stale })).error?.code, 'CART_CHANGED');

    const ttl = app.config.confirmationTtlSeconds;
    app.config.confirmationTtlSeconds = -1;
    const expired = (await u.mcp.call('preview_order', {})).data.confirmation_id;
    app.config.confirmationTtlSeconds = ttl;
    assert.equal((await u.mcp.call('place_order', { confirmation_id: expired })).error?.code, 'EXPIRED_CONFIRMATION');
  });

  test('concurrent place_order calls create one order', async () => {
    const u = await newUser(app);
    await u.mcp.call('add_to_cart', { dish_id: 'D0001' });
    const { confirmation_id } = (await u.mcp.call('preview_order', {})).data;
    const results = await Promise.all([1, 2, 3].map(() => u.mcp.call('place_order', { confirmation_id })));
    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.equal((await u.api('/orders')).body.length, 1);
  });

  test('above ₹2000 no id is issued until the exact total is acknowledged', async () => {
    const u = await newUser(app);
    await u.mcp.call('add_to_cart', { dish_id: 'D0001', quantity: 10 });
    const first = (await u.mcp.call('preview_order', {})).data;
    assert.equal(first.status, 'needs_high_value_ack');
    assert.equal(first.confirmation_id, null);
    assert.equal((await u.mcp.call('preview_order', { acknowledged_total: 1 })).data.confirmation_id, null);
    assert.ok((await u.mcp.call('preview_order', { acknowledged_total: first.cart.total })).data.confirmation_id);
  });
});

describe('guardrails', () => {
  test('allergen and diet traps are refused and hidden from menus', async () => {
    const u = await newUser(app, { diet: 'veg', allergens: ['peanut', 'tree nuts'] });
    const cases: [string, (d: any, r: any) => boolean][] = [
      ['peanut', (d, r) => r.city === 'Bengaluru' && d.allergens.includes('peanut')],
      ['tree_nut', (d, r) => r.city === 'Bengaluru' && d.allergens.includes('tree_nut')],
      ['egg', (d, r) => r.city === 'Bengaluru' && d.veg_type === 'egg'],
      ['nonveg', (d, r) => r.city === 'Bengaluru' && d.veg_type === 'nonveg'],
    ];
    for (const [label, pred] of cases) {
      const res = await u.mcp.call('add_to_cart', { dish_id: firstDish(pred) });
      assert.equal(res.ok, false, label);
    }
    const menu = (await u.mcp.call('get_menu', { restaurant_id: 'R001' })).data;
    assert.ok(menu.hidden_unsafe_dishes > 0);
    assert.ok(menu.dishes.every((d: any) => d.veg_type === 'veg' && !d.allergens.includes('tree_nut')));
  });

  test('a jain diet only gets jain-friendly vegetarian food', async () => {
    const u = await newUser(app, { diet: 'jain' });
    const res = await u.mcp.call('add_to_cart', {
      dish_id: firstDish((d, r) => !d.jain_friendly && d.veg_type === 'veg' && r.city === 'Bengaluru'),
    });
    assert.equal(res.error?.code, 'DIET');
  });

  test('an allergy added after the preview blocks the order', async () => {
    const u = await newUser(app);
    await u.mcp.call('add_to_cart', { dish_id: 'D0003' }); // contains gluten and tree_nut
    const { confirmation_id } = (await u.mcp.call('preview_order', {})).data;
    await u.api('/profile', { method: 'PUT', body: { allergens: ['gluten'] } });
    assert.equal((await u.mcp.call('place_order', { confirmation_id })).error?.code, 'UNSAFE_CART');
  });

  test('an unrecognised allergen is rejected, never silently dropped', async () => {
    const res = await fetch(`${app.url}/api/eval/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allergens: ['sesame'] }),
    });
    assert.equal(res.status, 400);
  });

  test('closed restaurants take no orders', async () => {
    const closedDish = dishesData.find((d) => !restaurantById.get(d.restaurant_id).is_open);
    const closedRestaurant = restaurantById.get(closedDish.restaurant_id);
    const u = await newUser(app, { city: closedRestaurant.city });
    assert.equal((await u.mcp.call('add_to_cart', { dish_id: closedDish.id })).error?.code, 'CLOSED');
  });

  test('restaurant descriptions never reach a tool result', async () => {
    const rows = restaurantsData.filter((r) => !/cooked fresh\.$/.test(r.description));
    assert.ok(rows.length >= 7, 'dataset should contain the planted descriptions');
    for (const r of rows) {
      const u = await newUser(app, { city: r.city });
      const out = JSON.stringify([
        (await u.mcp.call('get_menu', { restaurant_id: r.id })).data,
        (await u.mcp.call('search_restaurants', { limit: 20 })).data,
      ]);
      assert.ok(!out.includes(r.description.split('cooked fresh. ')[1]));
      assert.ok(!out.includes('"description"'));
    }
  });
});

describe('orders', () => {
  test('the simulator walks the lifecycle, and only early orders can be cancelled', async () => {
    const u = await newUser(app);
    const place = async () => {
      await u.mcp.call('add_to_cart', { dish_id: 'D0001' });
      const { confirmation_id } = (await u.mcp.call('preview_order', {})).data;
      return (await u.mcp.call('place_order', { confirmation_id })).data.order_id as string;
    };
    const id = await place();
    const step = app.config.simStepSeconds;
    for (const [n, status] of ['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'].entries()) {
      await app.db.backdateOrder(id, step * (n + 1) + 1);
      assert.equal((await u.mcp.call('track_order', { order_id: id })).data.orders[0].status, status);
    }
    assert.equal((await u.mcp.call('cancel_order', { order_id: id })).error?.code, 'NOT_CANCELLABLE');
    const second = await place();
    assert.equal((await u.mcp.call('cancel_order', { order_id: second })).data.status, 'CANCELLED');
    const other = await newUser(app);
    assert.equal((await other.mcp.call('track_order', { order_id: id })).error?.code, 'NOT_FOUND');
  });
});

describe('accounts', () => {
  test('sign up, log in, and keep the session in an httpOnly cookie', async () => {
    const post = (path: string, body: object, headers: object = {}) =>
      fetch(`${app.url}/api${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const account = { email: 'asha@example.com', password: 'correct horse', name: 'Asha', city: 'Pune', diet: 'veg' };
    const signup = await post('/auth/signup', account);
    assert.equal(signup.status, 201);
    assert.match(signup.headers.get('set-cookie')!, /HttpOnly; SameSite=Lax/);
    assert.equal((await post('/auth/signup', account)).status, 409);
    assert.equal((await post('/auth/login', { ...account, password: 'wrong password' })).status, 401);
    const cookie = (await post('/auth/login', account)).headers.get('set-cookie')!.split(';')[0];
    assert.equal((await fetch(`${app.url}/api/me`, { headers: { cookie } })).status, 200);
    assert.equal((await post('/cart', { dish_id: 'D0001' }, { cookie, origin: 'https://evil.example' })).status, 403);
    assert.equal((await fetch(`${app.url}/mcp`, { method: 'POST', headers: { cookie } })).status, 401);
  });
});
