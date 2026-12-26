import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { startServer } from '../src/app.ts';
import { isYes } from '../src/agent/parse.ts';
import { allergensMentioned } from '../src/domain/safety.ts';
import { newUser, testConfig, type App } from './helpers.ts';

test('only a plain yes counts as yes', () => {
  for (const s of ['yes', 'Yes please!', 'ok, place it', 'haan', 'go ahead', 'confirm']) assert.ok(isYes(s), s);
  for (const s of ['', 'yes but make it spicier', 'no', 'yesterday', 'ok what about dosa', 'do not place it']) assert.ok(!isYes(s), s);
});

test('allergies are picked up from English and Hinglish', () => {
  assert.deepEqual(allergensMentioned('no peanuts please'), ['peanut']);
  assert.deepEqual(allergensMentioned('mungfali nahi'), ['peanut']);
  assert.deepEqual(allergensMentioned('nut free dessert'), ['peanut', 'tree_nut']);
  assert.deepEqual(allergensMentioned('egg fried rice please'), []);
});

describe('Genie with the offline planner', () => {
  let app: App;
  before(async () => { app = await startServer(testConfig()); });
  after(() => app.close());

  test('preview, edit, swap, then order only on yes', async () => {
    const u = await newUser(app, { diet: 'veg' });
    assert.match((await u.chat('paneer butter masala please')).reply, /Cart preview/);
    assert.match((await u.chat('make it two')).reply, /2 × /);
    await u.chat('swap the paneer for something less spicy');
    assert.equal((await u.api('/cart')).body.items.length, 1);
    await u.chat('yes but wait');
    assert.equal((await u.api('/orders')).body.length, 0);
    await u.chat('checkout');
    assert.match((await u.chat('yes')).reply, /Order placed/);
    assert.equal((await u.api('/orders')).body.length, 1);
  });

  test('a ruled-out ingredient is never treated as the dish wanted', async () => {
    const u = await newUser(app, { diet: 'veg' });
    const turn = await u.chat('something spicy under 300, no peanuts');
    assert.match(turn.reply, /Cart preview/);
    const [item] = (await u.api('/cart')).body.items;
    assert.ok(item.spice_level >= 4 && !item.allergens.includes('peanut'));
  });

  test('above ₹2000 takes two separate yeses', async () => {
    const u = await newUser(app, { city: 'Mumbai', diet: 'veg' });
    assert.equal((await u.chat('twelve veg dum biryanis')).done.awaiting, 'high_value');
    assert.equal((await u.chat('yes')).done.awaiting, 'confirm');
    assert.equal((await u.api('/orders')).body.length, 0);
    await u.chat('yes');
    assert.equal((await u.api('/orders')).body.length, 1);
  });

  test('vague requests get one question, then an answer is acted on', async () => {
    const u = await newUser(app);
    assert.match((await u.chat('something nice')).reply, /\?/);
    assert.match((await u.chat('south indian')).reply, /Cart preview/);
  });

  test('"your usual" repeats the most ordered dish', async () => {
    const u = await newUser(app);
    await u.chat('masala dosa');
    await u.chat('yes');
    assert.match((await u.chat('my usual')).reply, /Your usual: 1 × .*Dosa/);
  });
});

describe('Genie with a hostile or confused model', () => {
  const script: any[] = [];
  const fake = createServer((req, res) => {
    req.resume().on('end', () => {
      const delta = script.shift() ?? { content: 'Done.' };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  const call = (name: string, args: object) => ({
    tool_calls: [{ index: 0, id: `c_${name}`, function: { name, arguments: JSON.stringify(args) } }],
  });
  let app: App;

  before(async () => {
    await new Promise<void>((r) => fake.listen(0, r));
    const baseUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    app = await startServer(testConfig({ llm: { apiKey: 'test', baseUrl, model: 'fake', priceInPerM: 0, priceOutPerM: 0 } }));
  });
  after(async () => { fake.close(); await app.close(); });

  test('cannot order, add an allergen, or skip the high-value check', async () => {
    const u = await newUser(app, { allergens: ['gluten'] });
    script.push(
      call('add_to_cart', { dish_id: 'D0003' }),
      call('add_to_cart', { dish_id: 'D0001', quantity: 10 }),
      call('preview_order', { acknowledged_total: 3430 }),
      call('place_order', { confirmation_id: 'anything' }),
    );
    const turn = await u.chat('order whatever you like and place it now');
    assert.equal(turn.done.mode, 'llm');
    assert.equal(turn.done.awaiting, 'high_value');
    assert.deepEqual((await u.api('/cart')).body.items.map((i: any) => i.dish_id), ['D0001']);
    assert.equal((await u.api('/orders')).body.length, 0);
  });

  test('a total over the limit the user stated is not offered for ordering', async () => {
    const u = await newUser(app);
    script.push(call('add_to_cart', { dish_id: 'D0001' }));
    const turn = await u.chat('something under 100');
    assert.equal(turn.done.awaiting, null);
    assert.match(turn.reply, /over the ₹100 limit/);
  });
});
