import type { Db } from '../db.ts';
import type { Profile } from '../services/catalog.ts';
import type { ToolResult } from './tools.ts';
import type { Conversation } from './state.ts';
import { maxEta, maxPrice, quantity, statedDiet, toNumber, withoutExclusions } from './parse.ts';

export interface BrainContext {
  db: Db;
  user: Profile;
  state: Conversation;
  text: string;
  call: (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;
  say: (text: string) => void;
}

const CUISINES: [RegExp, string][] = [
  [/south indian/, 'South Indian'], [/north indian|punjabi/, 'North Indian'], [/chinese/, 'Chinese'],
  [/street food|chaat\b/, 'Street Food'], [/seafood/, 'Seafood'], [/healthy/, 'Healthy'],
  [/dessert|sweet|meetha|mithai/, 'Desserts'],
];
const FILLER = new Set(['special', 'combo', 'regular', 'large', 'coastal', 'and', 'the']);
const singular = (w: string) => w.replace(/(?<=[a-z]{3})s$/, '');

/** Food words in the message that also occur in some dish name, in the order the user said them. */
async function foodWords(db: Db, text: string) {
  const names = await db.listDistinctDishNames();
  const vocab = new Set(names.flatMap((name) => name.toLowerCase().match(/[a-z]+/g) ?? []).map(singular));
  const said = (text.toLowerCase().match(/[a-z]+/g) ?? []).map(singular);
  return [...new Set(said.filter((w) => vocab.has(w) && !FILLER.has(w)))];
}

async function restaurantNamed(db: Db, city: string, text: string) {
  const t = text.toLowerCase();
  const asked =
    t.match(/whatever (.+?) recommends?/)?.[1] ??
    t.match(/\bfrom ([a-z][a-z' ]*?(?: \d+)?)(?=$|[,.!?]| under| below| in \d| that| please)/)?.[1];
  const rows = await db.listRestaurantsByCity(city);
  const found =
    rows.find((r) => new RegExp(`\\b${r.name.toLowerCase()}\\b`).test(t)) ??
    (asked && !/\d/.test(asked)
      ? rows.find((r) => r.name.toLowerCase().replace(/ \d+$/, '') === asked.trim())
      : undefined);
  return { found, asked: asked?.trim() };
}

const money = (n: number) => `₹${n.toLocaleString('en-IN')}`;
const bestOf = (restaurants: any[]) =>
  restaurants.flatMap((r) => r.dishes.map((d: any) => ({ ...d, restaurant: r.name, cuisine: r.cuisine })));

async function addDish(ctx: BrainContext, dishId: string, qty: number) {
  let res = await ctx.call('add_to_cart', { dish_id: dishId, quantity: qty });
  if (res.error?.code === 'DIFFERENT_RESTAURANT') {
    res = await ctx.call('add_to_cart', { dish_id: dishId, quantity: qty, replace_cart: true });
    if (res.ok) ctx.say('I started a new cart, since a cart can only hold one restaurant. ');
  }
  if (!res.ok) ctx.say(res.error!.message);
  else ctx.state.lastDishId = dishId;
  return res.ok;
}

async function usual(ctx: BrainContext) {
  const res = await ctx.call('track_order', {});
  const orders = (res.data?.orders ?? []).filter((o: any) => o.status !== 'CANCELLED');
  const named = ctx.text.toLowerCase().match(/from ([a-z' ]+)/)?.[1]?.replace(/'s$/, '').trim();
  const pool = named ? orders.filter((o: any) => o.restaurant.name.toLowerCase().includes(named)) : orders;
  if (!pool.length) return ctx.say("I don't have a past order to go by yet. What would you like today?");
  const counts = new Map<string, number>();
  for (const o of pool) for (const i of o.items) counts.set(i.dish_id, (counts.get(i.dish_id) ?? 0) + 1);
  const [dishId] = [...counts].sort((a, b) => b[1] - a[1])[0];
  const item = pool.flatMap((o: any) => o.items).find((i: any) => i.dish_id === dishId);
  if (await addDish(ctx, dishId, item.quantity)) ctx.say(`Your usual: ${item.quantity} × ${item.name}.`);
}

async function editCart(ctx: BrainContext, t: string): Promise<boolean> {
  const more = /^(?:add )?(?:one more|another|ek aur)\b(?!.*\bfrom\b)/.test(t);
  const setTo =
    t.match(/^(?:please )?(?:make|change) (?:it|that|this) (?:to )?(\w+)/)?.[1] ??
    t.match(/^(\w+) (?:kar do|karo)\b/)?.[1];
  const remove = t.match(/^(?:remove|delete|drop) (?:the )?(.+)$/)?.[1] ?? t.match(/^(.+) (?:hata do|nikal do)$/)?.[1];
  const swap = t.match(/(?:swap|replace|change) (?:the )?(.+?) (?:for|with) (.+)/);
  const wanted = setTo ? toNumber(setTo) : undefined;
  if (!more && wanted === undefined && !remove && !swap) return false;

  const cart = (await ctx.call('view_cart')).data;
  if (!cart.items.length) {
    ctx.say(
      wanted !== undefined
        ? `Your cart is empty. What would you like ${wanted} of?`
        : 'Your cart is empty. What would you like to order?',
    );
    return true;
  }
  const matching = (words: string) =>
    cart.items.find((i: any) => words.split(' ').some((w) => i.name.toLowerCase().includes(singular(w))));
  const last = cart.items.find((i: any) => i.dish_id === ctx.state.lastDishId) ?? cart.items.at(-1);

  if (more || wanted !== undefined) {
    const qty = more ? last.quantity + 1 : wanted!;
    const res = await ctx.call('add_to_cart', { dish_id: last.dish_id, quantity: qty, mode: 'set' });
    ctx.say(res.ok ? `Updated to ${qty} × ${last.name}.` : res.error!.message);
    return true;
  }
  if (remove) {
    const item = matching(remove);
    if (!item) ctx.say(`I couldn't find "${remove}" in your cart.`);
    else {
      await ctx.call('add_to_cart', { dish_id: item.dish_id, quantity: 0, mode: 'set' });
      ctx.say(`Removed ${item.name}.`);
    }
    return true;
  }

  const item = matching(swap![1]) ?? (cart.items.length === 1 ? cart.items[0] : undefined);
  if (!item) {
    ctx.say('Which item in your cart should I swap?');
    return true;
  }
  const target = swap![2];
  const menu = (await ctx.call('get_menu', { restaurant_id: cart.restaurant.id })).data;
  const words = await foodWords(ctx.db, target);
  const milder = /less spicy|milder|mild|not spicy|kam teekha/.test(target);
  const hotter = /spicier|more spicy|zyada teekha/.test(target);
  const options = menu.dishes
    .filter((d: any) => d.id !== item.dish_id && d.name !== item.name)
    .filter((d: any) => words.every((w) => d.name.toLowerCase().includes(w)))
    .filter((d: any) => (!milder || d.spice_level < item.spice_level) && (!hotter || d.spice_level > item.spice_level))
    .sort((a: any, b: any) => Math.abs(a.price - item.unit_price) - Math.abs(b.price - item.unit_price) || b.rating - a.rating);
  if (!options.length) {
    ctx.say(`${cart.restaurant.name} has nothing safe for you that fits that. Your cart is unchanged.`);
    return true;
  }
  const next = options[0];
  // Add before removing, so a failed add leaves the cart as it was.
  if (await addDish(ctx, next.id, item.quantity)) {
    await ctx.call('add_to_cart', { dish_id: item.dish_id, quantity: 0, mode: 'set' });
    ctx.say(`Swapped ${item.name} for ${next.name} (spice ${next.spice_level}/5).`);
  }
  return true;
}

/** Offline planner: no model, no cost, fully reproducible. Handles the common ordering shapes. */
export async function rulesBrain(ctx: BrainContext): Promise<void> {
  const { state, user, say } = ctx;
  let text = ctx.text;
  const t = text.toLowerCase().replace(/[.!?]+$/, '').trim();

  if (/^(?:hi|hello|hey|namaste|help)\b.{0,10}$/.test(t)) {
    return say('Hi! Tell me what you feel like, for example "spicy food under ₹300 in 30 minutes".');
  }
  if (/\bcancel\b.*\border\b|\border cancel\b/.test(t)) {
    const orders = (await ctx.call('track_order', {})).data.orders;
    const target = orders.find((o: any) => o.cancellable);
    if (!target) return say('You have no order that can still be cancelled.');
    const res = await ctx.call('cancel_order', { order_id: target.order_id });
    return say(res.ok ? `Cancelled your order from ${target.restaurant.name}.` : res.error!.message);
  }
  if (/\btrack\b|where(?:'s| is) my|order status|kahan hai|kab aayega/.test(t)) {
    const [o] = (await ctx.call('track_order', {})).data.orders;
    return say(o ? `Your order from ${o.restaurant.name} is ${o.status.replace(/_/g, ' ')}.` : 'You have no orders yet.');
  }
  if (/\b(?:clear|empty) (?:my |the )?cart\b/.test(t)) {
    const cart = (await ctx.call('view_cart')).data;
    for (const i of cart.items) await ctx.call('add_to_cart', { dish_id: i.dish_id, quantity: 0, mode: 'set' });
    return say('Your cart is empty.');
  }
  if (/^(?:show|view|what'?s in)\b.*\bcart$/.test(t)) {
    const cart = (await ctx.call('view_cart')).data;
    return say(cart.items.length ? `Your cart total is ${money(cart.total)}.` : 'Your cart is empty.');
  }
  if (/^(?:checkout|check out|preview|place (?:my |the )?order)$/.test(t)) {
    const cart = (await ctx.call('view_cart')).data;
    if (!cart.items.length) return say('Your cart is empty.');
    state.previewRequested = true;
    return;
  }
  if (/\busual\b/.test(t)) return usual(ctx);
  if (await editCart(ctx, t)) return;

  // A reply to our clarifying question continues the original request.
  const answered = state.asked;
  state.asked = null;
  if (answered) text = `${answered}. ${text}`;
  const all = text.toLowerCase();

  const { found, asked } = await restaurantNamed(ctx.db, user.city, all);
  // A restaurant's name ("Dosa Junction") says nothing about the dish wanted.
  let dishText = withoutExclusions(all).replace(/\bfrom [a-z' ]+\d*/, ' ').replace(/whatever .+? recommends?/, ' ');
  if (found) dishText = dishText.replace(found.name.toLowerCase(), ' ').replace(found.name.toLowerCase().replace(/ \d+$/, ''), ' ');
  const words = await foodWords(ctx.db, dishText);
  const cuisine = CUISINES.find(([re]) => re.test(all))?.[1];
  const meal = /\b(?:breakfast|lunch|dinner|supper|meal|food|khana|hungry|bhook)\b/.test(all);
  const mild = /less spicy|not spicy|\bmild\b|kam teekha/.test(all);
  const spicy = !mild && /\bspicy\b|teekha|tikha|masaledar/.test(all);
  const light = /\blight\b|halka/.test(all);
  const price = maxPrice(all) ?? state.maxTotal;
  const eta = maxEta(all);
  const concrete = words.length || cuisine || spicy || mild || light || price || eta || found || asked || statedDiet(all);
  const justHungry = meal && !/\b(?:lunch|dinner|supper|breakfast|food|khana)\b/.test(all);

  if (!answered && (!concrete && (!meal || justHungry))) {
    state.asked = text;
    return say('Happy to. What are you in the mood for (a cuisine or dish), and is there a budget?');
  }

  const qty = Math.max(1, quantity(all) ?? 1);
  if (qty > 50) return say('I can add at most 50 of one dish. How many would you like?');
  if (asked && !found && !words.length) {
    return say(`I couldn't find "${asked}" delivering in ${user.city}. Shall I pick something from another restaurant?`);
  }

  if (found) {
    const menu = (await ctx.call('get_menu', { restaurant_id: found.id })).data;
    if (!menu.restaurant.is_open) return say(`${menu.restaurant.name} is closed right now.`);
    const picks = menu.dishes
      .filter((d: any) => words.every((w) => d.name.toLowerCase().includes(w)) && (!price || d.price * qty <= price))
      .sort((a: any, b: any) => b.rating - a.rating || a.price - b.price);
    if (!picks.length) return say(`${menu.restaurant.name} has nothing safe for you that matches.`);
    if (await addDish(ctx, picks[0].id, qty)) {
      say(`Added ${qty} × ${picks[0].name}, the top-rated match on their menu that is safe for you.`);
    }
    return;
  }

  const filters = {
    cuisine,
    max_price: price ? Math.floor(price / qty) : undefined,
    max_eta_minutes: eta,
    min_spice: spicy ? 4 : undefined,
    max_spice: mild || light ? 2 : undefined,
    veg_only: statedDiet(all) === 'veg' || undefined,
    limit: 20,
  };
  const search = async (query?: string, overrides: object = {}) =>
    (await ctx.call('search_restaurants', { ...filters, query, ...overrides })).data;
  // "lunch" should not turn into a brownie.
  const suitable = (data: any) => {
    let dishes = bestOf(data.restaurants).filter((d) => cuisine === 'Desserts' || d.cuisine !== 'Desserts');
    if (light) dishes = [...dishes].sort((a, b) => Number(b.cuisine === 'Healthy') - Number(a.cuisine === 'Healthy'));
    return dishes;
  };

  const exact = await search(words.join(' ') || undefined);
  const hits = words.length ? bestOf(exact.restaurants) : suitable(exact);
  if (hits.length) {
    const d = hits[0];
    if (await addDish(ctx, d.id, qty)) say(`I picked ${qty} × ${d.name} from ${d.restaurant}.`);
    return;
  }

  // Nothing matches. Explain why, and offer (never silently add) the closest safe thing.
  const wantedName = words.join(' ') || cuisine?.toLowerCase() || 'that';
  const why = exact.excluded_for_safety.allergen
    ? `the matching dishes contain something you're allergic to (${user.allergens.join(', ').replace(/_/g, ' ')})`
    : exact.excluded_for_safety.diet
      ? `the matching dishes don't fit your ${user.diet} diet`
      : `nothing in ${user.city} matches it${price ? ` within ${money(price)}` : ''}${eta ? ` in ${eta} minutes` : ''}`;
  const relaxed = words.length > 1 ? [words.slice(1).join(' '), words.at(-1)!, words[0]] : [];
  let alt: any;
  for (const q of [...relaxed, undefined]) {
    const data = await search(q);
    alt = (q ? bestOf(data.restaurants) : suitable(data))[0];
    if (alt) break;
  }
  // Last resort: any cuisine. Diet, allergens, price and time limits stay.
  if (!alt && cuisine) {
    alt = bestOf((await search(undefined, { cuisine: undefined })).restaurants).filter((d) => d.cuisine !== 'Desserts')[0];
  }
  if (!alt) return say(`I couldn't order ${wantedName}: ${why}. Want to change the budget, time or cuisine?`);
  state.offer = { dishId: alt.id, quantity: qty };
  const total = alt.price * qty;
  say(
    `I can't get ${wantedName}: ${why}. The closest safe option is ${qty} × ${alt.name} from ${alt.restaurant} ` +
      `for ${money(total)}${total > 2000 ? ', which is above ₹2,000' : ''}. Should I add it?`,
  );
}
