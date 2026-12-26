import type { Config } from '../config.ts';
import type { Queryable } from '../db.ts';
import { AppError } from '../errors.ts';
import { clean, getRestaurant } from './catalog.ts';

export const LIFECYCLE = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
export type Status = (typeof LIFECYCLE)[number] | 'CANCELLED';
const CANCELLABLE: Status[] = ['PLACED', 'ACCEPTED'];

export interface OrderRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  status: Status;
  items: { dish_id: string; name: string; quantity: number; unit_price: number; line_total: number }[];
  total: number;
  eta_minutes: number;
  address: string;
  created_at: Date | string;
}

export async function orderView(q: Queryable, o: OrderRow) {
  const r = await getRestaurant(q, o.restaurant_id);
  return {
    order_id: o.id,
    status: o.status,
    restaurant: { id: r.id, name: clean(r.name) },
    items: o.items.map(({ dish_id, name, quantity, unit_price, line_total }) => ({
      dish_id, name, quantity, unit_price, line_total,
    })),
    total: o.total,
    eta_minutes: o.eta_minutes,
    delivery_address: o.address,
    placed_at: new Date(o.created_at).toISOString(),
    cancellable: CANCELLABLE.includes(o.status),
  };
}

/**
 * The order-status simulator. Status is a function of the order's age, advanced forward only, so it
 * survives restarts and needs no worker. The background ticker and every read call this.
 */
export async function advanceOrders(q: Queryable, config: Config, userId?: string) {
  await q.advanceOrders(config.simStepSeconds, userId);
}

export async function listOrders(q: Queryable, config: Config, userId: string, orderId?: string, limit = 5) {
  await advanceOrders(q, config, userId);
  const rows = await q.listOrders(userId, orderId, limit);
  if (orderId && !rows.length) throw new AppError('NOT_FOUND', 'No such order', 404);
  return Promise.all(rows.map((r) => orderView(q, r)));
}

export async function cancelOrder(q: Queryable, config: Config, userId: string, orderId: string) {
  await advanceOrders(q, config, userId);
  const row = await q.cancelOrderIfAllowed(userId, orderId);
  if (row) return orderView(q, row);
  const [order] = await listOrders(q, config, userId, orderId);
  throw new AppError('NOT_CANCELLABLE', `Order is ${order.status} and can no longer be cancelled`, 409);
}
