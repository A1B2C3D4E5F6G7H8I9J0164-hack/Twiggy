import { createHash, randomBytes } from 'node:crypto';
import type { Config } from '../config.ts';
import type { Db, Queryable } from '../db.ts';
import { AppError } from '../errors.ts';
import { getProfile } from './auth.ts';
import { clearCart, viewCart, type Cart } from './cart.ts';
import { orderView } from './orders.ts';

/** Fingerprint of everything the user agreed to. Any change invalidates the confirmation. */
const cartHash = (cart: Cart) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        cart.restaurant?.id,
        cart.items.map((i) => [i.dish_id, i.quantity, i.unit_price]),
        cart.delivery_address,
      ]),
    )
    .digest('hex');

function assertOrderable(cart: Cart) {
  if (!cart.items.length || !cart.restaurant) throw new AppError('EMPTY_CART', 'Your cart is empty', 409);
  if (!cart.restaurant.is_open) throw new AppError('CLOSED', `${cart.restaurant.name} is closed`, 409);
  const unsafe = cart.items.find((i) => i.unsafe_reason);
  if (unsafe) throw new AppError('UNSAFE_CART', `Remove ${unsafe.name}: it ${unsafe.unsafe_reason}`, 422);
}

export async function previewOrder(db: Db, config: Config, userId: string, acknowledgedTotal?: number) {
  return db.tx(async (q) => {
    await q.lockUser(userId);
    const cart = await viewCart(q, config, await getProfile(q, userId));
    assertOrderable(cart);
    const highValue = cart.total > config.highValueLimit;
    if (highValue && acknowledgedTotal !== cart.total) {
      return {
        status: 'needs_high_value_ack' as const,
        confirmation_id: null,
        expires_at: null,
        cart,
        message:
          `The total is ₹${cart.total}, above ₹${config.highValueLimit}. Ask the user to confirm this amount, ` +
          `then call preview_order again with acknowledged_total: ${cart.total}.`,
      };
    }
    const id = `cnf_${randomBytes(18).toString('base64url')}`;
    const expires = new Date(Date.now() + config.confirmationTtlSeconds * 1000);
    // Only the newest preview can be used.
    await q.deleteUnusedConfirmations(userId);
    await q.createConfirmation({
      id,
      user_id: userId,
      cart_hash: cartHash(cart),
      total: cart.total,
      expires_at: expires,
    });
    return {
      status: 'ready' as const,
      confirmation_id: id,
      expires_at: expires.toISOString(),
      cart,
      message: 'Show this preview to the user. Call place_order only after they explicitly say yes.',
    };
  });
}

/** The only way an order is created. Needs an unexpired, unused confirmation id for the unchanged cart. */
export async function placeOrder(db: Db, config: Config, userId: string, confirmationId: string) {
  return db.tx(async (q: Queryable) => {
    await q.lockUser(userId);
    const conf = await q.getConfirmation(confirmationId, userId);
    if (!conf || conf.used_at) {
      throw new AppError('INVALID_CONFIRMATION', 'Unknown or already used confirmation id. Call preview_order.', 409);
    }
    if (new Date(conf.expires_at).getTime() <= Date.now()) {
      throw new AppError('EXPIRED_CONFIRMATION', 'That confirmation expired. Call preview_order again.', 409);
    }
    const user = await getProfile(q, userId);
    const cart = await viewCart(q, config, user);
    assertOrderable(cart);
    if (cartHash(cart) !== conf.cart_hash) {
      throw new AppError('CART_CHANGED', 'The cart changed after the preview. Call preview_order again.', 409);
    }
    const marked = await q.markConfirmationUsed(confirmationId);
    if (!marked) {
      throw new AppError('INVALID_CONFIRMATION', 'Unknown or already used confirmation id. Call preview_order.', 409);
    }
    const id = `ord_${randomBytes(9).toString('base64url')}`;
    const order = await q.createOrder({
      id,
      user_id: userId,
      restaurant_id: cart.restaurant!.id,
      status: 'PLACED',
      items: cart.items,
      total: cart.total,
      eta_minutes: cart.eta_minutes ?? 0,
      address: cart.delivery_address,
    });
    await clearCart(q, userId);
    return orderView(q, order);
  });
}
