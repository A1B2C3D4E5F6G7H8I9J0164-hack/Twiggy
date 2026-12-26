import type { Config } from '../config.ts';
import type { Db, Queryable } from '../db.ts';
import { distanceKm, MAX_DELIVERY_KM } from '../domain/geo.ts';
import { violation } from '../domain/safety.ts';
import { AppError } from '../errors.ts';
import { clean, etaMinutes, getRestaurant, isOpen, type Profile } from './catalog.ts';
import { getProfile } from './auth.ts';

export const MAX_QUANTITY = 50;

export async function viewCart(q: Queryable, config: Config, user: Profile) {
  const rows = await q.getCartDishes(user.id);
  const restaurant = rows.length ? await getRestaurant(q, rows[0].restaurant_id) : null;
  const items = rows.map((d) => {
    const bad = violation(user, d);
    return {
      dish_id: d.id,
      name: clean(d.name),
      quantity: d.quantity,
      unit_price: d.price,
      line_total: d.price * d.quantity,
      allergens: d.allergens,
      spice_level: d.spice_level,
      unsafe_reason: bad ? bad.message : null,
    };
  });
  const total = items.reduce((sum, i) => sum + i.line_total, 0);
  return {
    restaurant: restaurant && {
      id: restaurant.id,
      name: clean(restaurant.name),
      is_open: isOpen(config, restaurant),
    },
    items,
    total,
    eta_minutes: restaurant ? etaMinutes(user, restaurant, Math.max(...rows.map((r) => r.prep_minutes))) : null,
    over_budget: total > user.budget,
    budget: user.budget,
    delivery_address: user.address,
  };
}

export type Cart = Awaited<ReturnType<typeof viewCart>>;

export interface AddToCart {
  dish_id: string;
  quantity?: number;
  mode?: 'add' | 'set';
  replace_cart?: boolean;
}

/** `add` increments, `set` overwrites (0 removes). All safety rules are enforced here, inside one transaction. */
export async function addToCart(db: Db, config: Config, userId: string, input: AddToCart) {
  const { dish_id, mode = 'add', replace_cart = false } = input;
  const quantity = input.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_QUANTITY || (mode === 'add' && quantity === 0)) {
    throw new AppError('BAD_QUANTITY', `Quantity must be between 1 and ${MAX_QUANTITY} (0 only with mode "set")`);
  }
  return db.tx(async (q) => {
    await q.lockUser(userId);
    const user = await getProfile(q, userId);
    const existingQty = await q.getCartItemQuantity(userId, dish_id);
    if (quantity === 0) {
      await q.deleteCartItem(userId, dish_id);
      return viewCart(q, config, user);
    }

    const dish = await q.getDish(dish_id);
    if (!dish) throw new AppError('NOT_FOUND', `No dish with id ${clean(dish_id)}`, 404);
    const bad = violation(user, dish);
    if (bad) throw new AppError(bad.code, `Cannot add ${clean(dish.name)}: it ${bad.message}`, 422);
    const restaurant = await getRestaurant(q, dish.restaurant_id);
    if (!isOpen(config, restaurant)) throw new AppError('CLOSED', `${clean(restaurant.name)} is closed`, 409);
    if (distanceKm(user, restaurant) > MAX_DELIVERY_KM) {
      throw new AppError('NOT_DELIVERABLE', `${clean(restaurant.name)} does not deliver to your address`, 409);
    }

    const otherName = await q.getOtherCartRestaurantName(userId, restaurant.id);
    if (otherName) {
      if (!replace_cart) {
        throw new AppError(
          'DIFFERENT_RESTAURANT',
          `Your cart has items from ${clean(otherName)}. Pass replace_cart: true to start a new cart.`,
          409,
        );
      }
      await q.clearCart(userId);
    }

    const next = mode === 'add' ? (existingQty ?? 0) + quantity : quantity;
    if (next > MAX_QUANTITY) throw new AppError('BAD_QUANTITY', `At most ${MAX_QUANTITY} of one dish`);
    await q.upsertCartItem(userId, dish_id, next);
    return viewCart(q, config, user);
  });
}

export async function clearCart(q: Queryable, userId: string) {
  await q.clearCart(userId);
}
