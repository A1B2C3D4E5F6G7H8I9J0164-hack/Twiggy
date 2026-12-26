import { MongoClient, type ClientSession, type Db as MongoDatabase } from 'mongodb';
import type { Db, NewConfirmation, NewOrder, Queryable, RestaurantSeed } from './db.ts';
import type { Dish, Profile, Restaurant } from './services/catalog.ts';
import { LIFECYCLE, type OrderRow, type Status } from './services/orders.ts';
import type { Conversation } from './agent/state.ts';

interface UserDoc {
  _id: string;
  email: string;
  password_hash: string;
  name: string;
  diet: Profile['diet'];
  allergens: string[];
  city: string;
  address: string;
  lat: number;
  lng: number;
  budget: number;
  created_at: Date;
  _txSeq?: number;
}

interface TokenDoc {
  _id: string; // sha256 token hash
  user_id: string;
  expires_at: Date;
}

interface RestaurantDoc {
  _id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string; // untrusted; projected out on all reads
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface DishDoc {
  _id: string;
  restaurant_id: string;
  name: string;
  veg_type: Dish['veg_type'];
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

interface CartItemDoc {
  user_id: string;
  dish_id: string;
  quantity: number;
  added_at: Date;
}

interface ConfirmationDoc {
  _id: string;
  user_id: string;
  cart_hash: string;
  total: number;
  expires_at: Date;
  used_at: Date | null;
}

interface OrderDoc {
  _id: string;
  user_id: string;
  restaurant_id: string;
  status: Status;
  items: OrderRow['items'];
  total: number;
  eta_minutes: number;
  address: string;
  created_at: Date;
  updated_at: Date;
}

interface ChatSessionDoc {
  _id: string; // user_id
  state: Conversation;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const toRestaurant = (doc: Omit<RestaurantDoc, 'description'>): Restaurant => ({
  id: doc._id,
  name: doc.name,
  city: doc.city,
  cuisine: doc.cuisine,
  lat: doc.lat,
  lng: doc.lng,
  rating: doc.rating,
  open_hours: doc.open_hours,
  is_open: doc.is_open,
  price_band: doc.price_band,
});

const toDish = (doc: DishDoc): Dish => ({
  id: doc._id,
  restaurant_id: doc.restaurant_id,
  name: doc.name,
  veg_type: doc.veg_type,
  jain_friendly: doc.jain_friendly,
  spice_level: doc.spice_level,
  allergens: doc.allergens,
  price: doc.price,
  prep_minutes: doc.prep_minutes,
  rating: doc.rating,
});

const toOrder = (doc: OrderDoc): OrderRow => ({
  id: doc._id,
  user_id: doc.user_id,
  restaurant_id: doc.restaurant_id,
  status: doc.status,
  items: doc.items,
  total: doc.total,
  eta_minutes: doc.eta_minutes,
  address: doc.address,
  created_at: doc.created_at,
});

function resolveDbName(url: string, explicit?: string): string {
  if (explicit) return explicit;
  const withoutQuery = url.split('?')[0];
  const afterHost = withoutQuery.replace(/^mongodb(?:\+srv)?:\/\/[^/]+/, '');
  const pathDb = afterHost.replace(/^\/+/, '');
  return pathDb || 'twiggy_genie';
}

function makeQueryable(mdb: MongoDatabase, session?: ClientSession): Queryable {
  const users = mdb.collection<UserDoc>('users');
  const tokens = mdb.collection<TokenDoc>('tokens');
  const restaurants = mdb.collection<RestaurantDoc>('restaurants');
  const dishes = mdb.collection<DishDoc>('dishes');
  const cartItems = mdb.collection<CartItemDoc>('cart_items');
  const confirmations = mdb.collection<ConfirmationDoc>('confirmations');
  const orders = mdb.collection<OrderDoc>('orders');
  const chatSessions = mdb.collection<ChatSessionDoc>('chat_sessions');
  const opts = session ? { session } : undefined;

  return {
    async countRestaurants() {
      return restaurants.countDocuments({}, opts);
    },
    async seedCatalog(rList: RestaurantSeed[], dList: Dish[]) {
      if (rList.length) {
        await restaurants.bulkWrite(
          rList.map((r) => {
            const { id, ...rest } = r;
            return { updateOne: { filter: { _id: id }, update: { $setOnInsert: rest }, upsert: true } };
          }),
          opts,
        );
      }
      if (dList.length) {
        await dishes.bulkWrite(
          dList.map((d) => {
            const { id, ...rest } = d;
            return { updateOne: { filter: { _id: id }, update: { $setOnInsert: rest }, upsert: true } };
          }),
          opts,
        );
      }
    },
    async listCities() {
      const cities = await restaurants.distinct('city', {}, opts ?? {});
      return cities.sort();
    },
    async cityCentre(city: string) {
      const rows = await restaurants
        .aggregate<{ _id: string; lat: number; lng: number }>(
          [
            { $match: { city: new RegExp(`^${escapeRegex(city)}$`, 'i') } },
            { $group: { _id: '$city', lat: { $avg: '$lat' }, lng: { $avg: '$lng' } } },
          ],
          opts,
        )
        .toArray();
      if (!rows.length) return null;
      return { city: rows[0]._id, lat: rows[0].lat, lng: rows[0].lng };
    },
    async listRestaurantsByCity(city: string) {
      const rows = await restaurants.find({ city }, { ...opts, projection: { description: 0 } }).toArray();
      return rows.map(toRestaurant);
    },
    async getRestaurant(id: string) {
      const doc = await restaurants.findOne({ _id: id }, { ...opts, projection: { description: 0 } });
      return doc ? toRestaurant(doc) : null;
    },
    async listDishesByCity(city: string) {
      const rIds = await restaurants.find({ city }, { ...opts, projection: { _id: 1 } }).map((r) => r._id).toArray();
      if (!rIds.length) return [];
      const rows = await dishes.find({ restaurant_id: { $in: rIds } }, opts).toArray();
      return rows.map(toDish);
    },
    async listDishesByRestaurant(restaurantId: string) {
      const rows = await dishes.find({ restaurant_id: restaurantId }, opts).sort({ _id: 1 }).toArray();
      return rows.map(toDish);
    },
    async listDistinctDishNames() {
      return dishes.distinct('name', {}, opts ?? {});
    },
    async getDish(id: string) {
      const doc = await dishes.findOne({ _id: id }, opts);
      return doc ? toDish(doc) : null;
    },

    async lockUser(userId: string) {
      if (session) {
        // Touching the user document creates a transaction write conflict across concurrent ops for this user.
        await users.updateOne({ _id: userId }, { $inc: { _txSeq: 1 } }, opts);
      }
    },
    async getUserProfile(userId: string) {
      const doc = await users.findOne(
        { _id: userId },
        { ...opts, projection: { password_hash: 0, created_at: 0, _txSeq: 0 } },
      );
      if (!doc) return null;
      return {
        id: doc._id,
        name: doc.name,
        email: doc.email,
        diet: doc.diet,
        allergens: doc.allergens,
        city: doc.city,
        address: doc.address,
        lat: doc.lat,
        lng: doc.lng,
        budget: doc.budget,
      };
    },
    async getUserCredentials(email: string) {
      const doc = await users.findOne({ email: email.toLowerCase() }, { ...opts, projection: { password_hash: 1 } });
      return doc ? { id: doc._id, password_hash: doc.password_hash } : null;
    },
    async createUser(user: Profile & { password_hash: string }) {
      try {
        await users.insertOne(
          {
            _id: user.id,
            email: user.email.toLowerCase(),
            password_hash: user.password_hash,
            name: user.name,
            diet: user.diet,
            allergens: user.allergens,
            city: user.city,
            address: user.address,
            lat: user.lat,
            lng: user.lng,
            budget: user.budget,
            created_at: new Date(),
            _txSeq: 0,
          },
          opts,
        );
        return true;
      } catch (err: any) {
        if (err?.code === 11000) return false;
        throw err;
      }
    },
    async updateUserProfile(userId, fields) {
      await users.updateOne({ _id: userId }, { $set: fields }, opts);
    },
    async createToken(tokenHash: string, userId: string, expiresAt: Date) {
      await tokens.insertOne({ _id: tokenHash, user_id: userId, expires_at: expiresAt }, opts);
    },
    async findActiveTokenUser(tokenHash: string) {
      const doc = await tokens.findOne({ _id: tokenHash, expires_at: { $gt: new Date() } }, { ...opts, projection: { user_id: 1 } });
      return doc?.user_id ?? null;
    },
    async deleteToken(tokenHash: string) {
      await tokens.deleteOne({ _id: tokenHash }, opts);
    },

    async getCartDishes(userId: string) {
      const items = await cartItems.find({ user_id: userId }, opts).sort({ added_at: 1, dish_id: 1 }).toArray();
      if (!items.length) return [];
      const dishDocs = await dishes.find({ _id: { $in: items.map((i) => i.dish_id) } }, opts).toArray();
      const byId = new Map(dishDocs.map((d) => [d._id, toDish(d)]));
      return items
        .map((i) => {
          const d = byId.get(i.dish_id);
          return d ? { ...d, quantity: i.quantity } : null;
        })
        .filter((x): x is Dish & { quantity: number } => x !== null);
    },
    async getCartItemQuantity(userId: string, dishId: string) {
      const item = await cartItems.findOne({ user_id: userId, dish_id: dishId }, { ...opts, projection: { quantity: 1 } });
      return item?.quantity ?? null;
    },
    async getOtherCartRestaurantName(userId: string, restaurantId: string) {
      const items = await cartItems.find({ user_id: userId }, { ...opts, projection: { dish_id: 1 } }).toArray();
      if (!items.length) return null;
      const otherDish = await dishes.findOne(
        { _id: { $in: items.map((i) => i.dish_id) }, restaurant_id: { $ne: restaurantId } },
        { ...opts, projection: { restaurant_id: 1 } },
      );
      if (!otherDish) return null;
      const r = await restaurants.findOne({ _id: otherDish.restaurant_id }, { ...opts, projection: { name: 1 } });
      return r?.name ?? null;
    },
    async upsertCartItem(userId: string, dishId: string, quantity: number) {
      await cartItems.updateOne(
        { user_id: userId, dish_id: dishId },
        { $set: { quantity }, $setOnInsert: { added_at: new Date() } },
        { ...opts, upsert: true },
      );
    },
    async deleteCartItem(userId: string, dishId: string) {
      await cartItems.deleteOne({ user_id: userId, dish_id: dishId }, opts);
    },
    async clearCart(userId: string) {
      await cartItems.deleteMany({ user_id: userId }, opts);
    },

    async deleteUnusedConfirmations(userId: string) {
      await confirmations.deleteMany({ user_id: userId, used_at: null }, opts);
    },
    async createConfirmation(conf: NewConfirmation) {
      await confirmations.insertOne(
        {
          _id: conf.id,
          user_id: conf.user_id,
          cart_hash: conf.cart_hash,
          total: conf.total,
          expires_at: conf.expires_at,
          used_at: null,
        },
        opts,
      );
    },
    async getConfirmation(id: string, userId: string) {
      const doc = await confirmations.findOne({ _id: id, user_id: userId }, opts);
      return doc ? { cart_hash: doc.cart_hash, expires_at: doc.expires_at, used_at: doc.used_at } : null;
    },
    async markConfirmationUsed(id: string) {
      const res = await confirmations.updateOne({ _id: id, used_at: null }, { $set: { used_at: new Date() } }, opts);
      return res.modifiedCount > 0;
    },

    async createOrder(order: NewOrder) {
      const now = new Date();
      const doc: OrderDoc = {
        _id: order.id,
        user_id: order.user_id,
        restaurant_id: order.restaurant_id,
        status: order.status,
        items: order.items,
        total: order.total,
        eta_minutes: order.eta_minutes,
        address: order.address,
        created_at: now,
        updated_at: now,
      };
      await orders.insertOne(doc, opts);
      return toOrder(doc);
    },
    async advanceOrders(stepSeconds: number, userId?: string) {
      const stepMs = Math.max(stepSeconds, 0.001) * 1000;
      const now = Date.now();
      const filter = {
        status: { $nin: ['DELIVERED', 'CANCELLED'] as Status[] },
        ...(userId ? { user_id: userId } : {}),
      };
      const active = await orders.find(filter, { ...opts, projection: { status: 1, created_at: 1 } }).toArray();
      const ops = [];
      for (const o of active) {
        const currentIdx = LIFECYCLE.indexOf(o.status as (typeof LIFECYCLE)[number]);
        if (currentIdx < 0) continue;
        const stage = Math.min(LIFECYCLE.length - 1, Math.floor((now - o.created_at.getTime()) / stepMs));
        if (stage > currentIdx) {
          ops.push({
            updateOne: {
              filter: { _id: o._id, status: o.status },
              update: { $set: { status: LIFECYCLE[stage], updated_at: new Date(now) } },
            },
          });
        }
      }
      if (ops.length) await orders.bulkWrite(ops, opts);
    },
    async listOrders(userId: string, orderId?: string, limit = 5) {
      const filter = { user_id: userId, ...(orderId ? { _id: orderId } : {}) };
      const rows = await orders.find(filter, opts).sort({ created_at: -1 }).limit(limit).toArray();
      return rows.map(toOrder);
    },
    async cancelOrderIfAllowed(userId: string, orderId: string) {
      const doc = await orders.findOneAndUpdate(
        { _id: orderId, user_id: userId, status: { $in: ['PLACED', 'ACCEPTED'] } },
        { $set: { status: 'CANCELLED', updated_at: new Date() } },
        { ...opts, returnDocument: 'after' },
      );
      return doc ? toOrder(doc) : null;
    },
    async backdateOrder(orderId: string, seconds: number) {
      await orders.updateOne({ _id: orderId }, { $set: { created_at: new Date(Date.now() - seconds * 1000) } }, opts);
    },

    async getChatSession(userId: string) {
      const doc = await chatSessions.findOne({ _id: userId }, opts);
      return doc?.state ?? null;
    },
    async saveChatSession(userId: string, state: Conversation) {
      await chatSessions.updateOne({ _id: userId }, { $set: { state } }, { ...opts, upsert: true });
    },
  };
}

export async function openMongoDb(url: string, explicitDbName?: string): Promise<Db> {
  // Single-instance Express server (matches existing Postgres max: 10 and Atlas shared/free-tier limits).
  const client = new MongoClient(url, {
    maxPoolSize: 10, // conservative cap for single-process OLTP + Atlas M0/Flex limits
    minPoolSize: 0, // avoid holding idle connections when traffic is quiet
    maxIdleTimeMS: 60_000, // release idle sockets promptly
    connectTimeoutMS: 10_000, // fail fast if Atlas network/allowlist blocks connection
    serverSelectionTimeoutMS: 10_000, // fail fast if cluster is unreachable
    socketTimeoutMS: 30_000, // prevent hanging queries from occupying pool slots
  });
  await client.connect();
  const mdb = client.db(resolveDbName(url, explicitDbName));

  await Promise.all([
    mdb.collection('users').createIndex({ email: 1 }, { unique: true }),
    mdb.collection('tokens').createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 }),
    mdb.collection('restaurants').createIndex({ city: 1 }),
    mdb.collection('dishes').createIndex({ restaurant_id: 1 }),
    mdb.collection('cart_items').createIndex({ user_id: 1, dish_id: 1 }, { unique: true }),
    mdb.collection('confirmations').createIndex({ user_id: 1, used_at: 1 }),
    mdb.collection('orders').createIndex({ user_id: 1, created_at: -1 }),
  ]);

  const base = makeQueryable(mdb);
  return {
    kind: 'mongo',
    ...base,
    async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
      const session = client.startSession();
      try {
        let out!: T;
        await session.withTransaction(async () => {
          out = await fn(makeQueryable(mdb, session));
        });
        return out;
      } finally {
        await session.endSession();
      }
    },
    close: () => client.close(),
  };
}
