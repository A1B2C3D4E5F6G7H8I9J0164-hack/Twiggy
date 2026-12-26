import { readFileSync, mkdirSync } from 'node:fs';
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import type { Config } from './config.ts';
import type { ConfirmationRow, Db, NewConfirmation, NewOrder, Queryable, RestaurantSeed } from './db.ts';
import type { Dish, Profile, Restaurant } from './services/catalog.ts';
import type { OrderRow } from './services/orders.ts';
import type { Conversation } from './agent/state.ts';

interface RawQueryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
}

const SCHEMA = () => readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const RESTAURANT_COLS = 'id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band';

function makeQueryable(raw: RawQueryable): Queryable {
  return {
    async countRestaurants() {
      const [{ n }] = await raw.query<{ n: number }>('SELECT count(*)::int AS n FROM restaurants');
      return n;
    },
    async seedCatalog(restaurants: RestaurantSeed[], dishes: Dish[]) {
      if (restaurants.length) {
        await raw.query(
          `INSERT INTO restaurants SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(
             id text, name text, city text, cuisine text, description text, lat float8, lng float8,
             rating float8, open_hours text, is_open boolean, price_band int)
           ON CONFLICT (id) DO NOTHING`,
          [JSON.stringify(restaurants)],
        );
      }
      if (dishes.length) {
        await raw.query(
          `INSERT INTO dishes SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(
             id text, restaurant_id text, name text, veg_type text, jain_friendly boolean, spice_level int,
             allergens jsonb, price int, prep_minutes int, rating float8)
           ON CONFLICT (id) DO NOTHING`,
          [JSON.stringify(dishes)],
        );
      }
    },
    async listCities() {
      return (await raw.query<{ city: string }>('SELECT DISTINCT city FROM restaurants ORDER BY city')).map((r) => r.city);
    },
    async cityCentre(city: string) {
      const [row] = await raw.query<{ city: string; lat: number; lng: number }>(
        'SELECT city, avg(lat)::float8 AS lat, avg(lng)::float8 AS lng FROM restaurants WHERE lower(city) = lower($1) GROUP BY city',
        [city],
      );
      return row ?? null;
    },
    async listRestaurantsByCity(city: string) {
      return raw.query<Restaurant>(`SELECT ${RESTAURANT_COLS} FROM restaurants WHERE city = $1`, [city]);
    },
    async getRestaurant(id: string) {
      const [r] = await raw.query<Restaurant>(`SELECT ${RESTAURANT_COLS} FROM restaurants WHERE id = $1`, [id]);
      return r ?? null;
    },
    async listDishesByCity(city: string) {
      return raw.query<Dish>('SELECT d.* FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = $1', [city]);
    },
    async listDishesByRestaurant(restaurantId: string) {
      return raw.query<Dish>('SELECT * FROM dishes WHERE restaurant_id = $1 ORDER BY id', [restaurantId]);
    },
    async listDistinctDishNames() {
      return (await raw.query<{ name: string }>('SELECT DISTINCT name FROM dishes')).map((r) => r.name);
    },
    async getDish(id: string) {
      const [d] = await raw.query<Dish>('SELECT * FROM dishes WHERE id = $1', [id]);
      return d ?? null;
    },

    async lockUser(userId: string) {
      await raw.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    },
    async getUserProfile(userId: string) {
      const [u] = await raw.query<Profile>(
        'SELECT id, name, email, diet, allergens, city, address, lat, lng, budget FROM users WHERE id = $1',
        [userId],
      );
      return u ?? null;
    },
    async getUserCredentials(email: string) {
      const [u] = await raw.query<{ id: string; password_hash: string }>(
        'SELECT id, password_hash FROM users WHERE email = $1',
        [email.toLowerCase()],
      );
      return u ?? null;
    },
    async createUser(user: Profile & { password_hash: string }) {
      const rows = await raw.query(
        `INSERT INTO users (id, email, password_hash, name, diet, allergens, city, address, lat, lng, budget)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (email) DO NOTHING RETURNING id`,
        [
          user.id,
          user.email.toLowerCase(),
          user.password_hash,
          user.name,
          user.diet,
          JSON.stringify(user.allergens),
          user.city,
          user.address,
          user.lat,
          user.lng,
          user.budget,
        ],
      );
      return rows.length > 0;
    },
    async updateUserProfile(userId, fields) {
      await raw.query(
        'UPDATE users SET diet=$2, allergens=$3, city=$4, address=$5, lat=$6, lng=$7, budget=$8 WHERE id=$1',
        [userId, fields.diet, JSON.stringify(fields.allergens), fields.city, fields.address, fields.lat, fields.lng, fields.budget],
      );
    },
    async createToken(tokenHash: string, userId: string, expiresAt: Date) {
      await raw.query('INSERT INTO tokens (token_hash, user_id, expires_at) VALUES ($1,$2,$3)', [
        tokenHash,
        userId,
        expiresAt.toISOString(),
      ]);
    },
    async findActiveTokenUser(tokenHash: string) {
      const [row] = await raw.query<{ user_id: string }>(
        'SELECT user_id FROM tokens WHERE token_hash = $1 AND expires_at > now()',
        [tokenHash],
      );
      return row?.user_id ?? null;
    },
    async deleteToken(tokenHash: string) {
      await raw.query('DELETE FROM tokens WHERE token_hash = $1', [tokenHash]);
    },

    async getCartDishes(userId: string) {
      return raw.query<Dish & { quantity: number }>(
        `SELECT d.*, c.quantity FROM cart_items c JOIN dishes d ON d.id = c.dish_id
         WHERE c.user_id = $1 ORDER BY c.added_at, d.id`,
        [userId],
      );
    },
    async getCartItemQuantity(userId: string, dishId: string) {
      const [row] = await raw.query<{ quantity: number }>(
        'SELECT quantity FROM cart_items WHERE user_id = $1 AND dish_id = $2',
        [userId, dishId],
      );
      return row?.quantity ?? null;
    },
    async getOtherCartRestaurantName(userId: string, restaurantId: string) {
      const [other] = await raw.query<{ name: string }>(
        `SELECT r.name FROM cart_items c JOIN dishes d ON d.id = c.dish_id JOIN restaurants r ON r.id = d.restaurant_id
         WHERE c.user_id = $1 AND r.id <> $2 LIMIT 1`,
        [userId, restaurantId],
      );
      return other?.name ?? null;
    },
    async upsertCartItem(userId: string, dishId: string, quantity: number) {
      await raw.query(
        `INSERT INTO cart_items (user_id, dish_id, quantity) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, dish_id) DO UPDATE SET quantity = $3`,
        [userId, dishId, quantity],
      );
    },
    async deleteCartItem(userId: string, dishId: string) {
      await raw.query('DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2', [userId, dishId]);
    },
    async clearCart(userId: string) {
      await raw.query('DELETE FROM cart_items WHERE user_id = $1', [userId]);
    },

    async deleteUnusedConfirmations(userId: string) {
      await raw.query('DELETE FROM confirmations WHERE user_id = $1 AND used_at IS NULL', [userId]);
    },
    async createConfirmation(conf: NewConfirmation) {
      await raw.query(
        'INSERT INTO confirmations (id, user_id, cart_hash, total, expires_at) VALUES ($1,$2,$3,$4,$5)',
        [conf.id, conf.user_id, conf.cart_hash, conf.total, conf.expires_at.toISOString()],
      );
    },
    async getConfirmation(id: string, userId: string) {
      const [conf] = await raw.query<ConfirmationRow>(
        'SELECT cart_hash, expires_at, used_at FROM confirmations WHERE id = $1 AND user_id = $2',
        [id, userId],
      );
      return conf ?? null;
    },
    async markConfirmationUsed(id: string) {
      const rows = await raw.query('UPDATE confirmations SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING id', [id]);
      return rows.length > 0;
    },

    async createOrder(order: NewOrder) {
      const [row] = await raw.query<OrderRow>(
        `INSERT INTO orders (id, user_id, restaurant_id, status, items, total, eta_minutes, address)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [order.id, order.user_id, order.restaurant_id, order.status, JSON.stringify(order.items), order.total, order.eta_minutes, order.address],
      );
      return row;
    },
    async advanceOrders(stepSeconds: number, userId?: string) {
      const step = Math.max(stepSeconds, 0.001);
      await raw.query(
        `WITH due AS (
           SELECT id, LEAST(4, floor(extract(epoch FROM now() - created_at) / $1::float8))::int AS stage
           FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') AND ($2::text IS NULL OR user_id = $2)
         )
         UPDATE orders o SET status = (ARRAY['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED'])[due.stage + 1],
           updated_at = now()
         FROM due WHERE o.id = due.id
           AND due.stage > array_position(ARRAY['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED'], o.status) - 1`,
        [step, userId ?? null],
      );
    },
    async listOrders(userId: string, orderId?: string, limit = 5) {
      return raw.query<OrderRow>(
        `SELECT * FROM orders WHERE user_id = $1 AND ($2::text IS NULL OR id = $2) ORDER BY created_at DESC LIMIT $3`,
        [userId, orderId ?? null, limit],
      );
    },
    async cancelOrderIfAllowed(userId: string, orderId: string) {
      const [row] = await raw.query<OrderRow>(
        `UPDATE orders SET status = 'CANCELLED', updated_at = now()
         WHERE id = $1 AND user_id = $2 AND status IN ('PLACED','ACCEPTED') RETURNING *`,
        [orderId, userId],
      );
      return row ?? null;
    },
    async backdateOrder(orderId: string, seconds: number) {
      await raw.query('UPDATE orders SET created_at = now() - make_interval(secs => $2) WHERE id = $1', [orderId, seconds]);
    },

    async getChatSession(userId: string) {
      const [row] = await raw.query<{ state: Conversation }>('SELECT state FROM chat_sessions WHERE user_id = $1', [userId]);
      return row?.state ?? null;
    },
    async saveChatSession(userId: string, state: Conversation) {
      await raw.query(
        'INSERT INTO chat_sessions (user_id, state) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET state = $2',
        [userId, JSON.stringify(state)],
      );
    },
  };
}

/** Postgres when DATABASE_URL is set; otherwise embedded Postgres (PGlite), in memory if pgliteDir is ''. */
export async function openPgDb(config: Pick<Config, 'databaseUrl' | 'pgliteDir'>): Promise<Db> {
  if (config.databaseUrl) {
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
    await pool.query(SCHEMA());
    const wrap = (c: pg.Pool | pg.PoolClient): RawQueryable => ({
      query: async (sql, params) => (await c.query(sql, params as any[])).rows,
    });
    return {
      kind: 'postgres',
      ...makeQueryable(wrap(pool)),
      async tx(fn) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const out = await fn(makeQueryable(wrap(client)));
          await client.query('COMMIT');
          return out;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
  }

  if (config.pgliteDir) mkdirSync(config.pgliteDir, { recursive: true });
  const lite = new PGlite(config.pgliteDir || undefined);
  await lite.exec(SCHEMA());
  const raw: RawQueryable = {
    query: async (sql, params) => (await lite.query(sql, params as any[])).rows as any[],
  };
  return {
    kind: 'pglite',
    ...makeQueryable(raw),
    tx: (fn) =>
      lite.transaction((t) =>
        fn(makeQueryable({ query: async (sql, params) => (await t.query(sql, params as any[])).rows as any[] })),
      ) as Promise<any>,
    close: () => lite.close(),
  };
}
