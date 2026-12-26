import type { Config } from './config.ts';
import type { Dish, Profile, Restaurant } from './services/catalog.ts';
import type { OrderRow } from './services/orders.ts';
import type { Conversation } from './agent/state.ts';

export interface RestaurantSeed extends Restaurant {
  description: string;
}

export interface ConfirmationRow {
  cart_hash: string;
  expires_at: Date;
  used_at: Date | null;
}

export interface NewConfirmation {
  id: string;
  user_id: string;
  cart_hash: string;
  total: number;
  expires_at: Date;
}

export type NewOrder = Omit<OrderRow, 'created_at'>;

export interface Queryable {
  // Catalog
  countRestaurants(): Promise<number>;
  seedCatalog(restaurants: RestaurantSeed[], dishes: Dish[]): Promise<void>;
  listCities(): Promise<string[]>;
  cityCentre(city: string): Promise<{ city: string; lat: number; lng: number } | null>;
  listRestaurantsByCity(city: string): Promise<Restaurant[]>;
  getRestaurant(id: string): Promise<Restaurant | null>;
  listDishesByCity(city: string): Promise<Dish[]>;
  listDishesByRestaurant(restaurantId: string): Promise<Dish[]>;
  listDistinctDishNames(): Promise<string[]>;
  getDish(id: string): Promise<Dish | null>;

  // Auth & Users
  lockUser(userId: string): Promise<void>;
  getUserProfile(userId: string): Promise<Profile | null>;
  getUserCredentials(email: string): Promise<{ id: string; password_hash: string } | null>;
  createUser(user: Profile & { password_hash: string }): Promise<boolean>;
  updateUserProfile(
    userId: string,
    fields: Pick<Profile, 'diet' | 'allergens' | 'city' | 'address' | 'lat' | 'lng' | 'budget'>,
  ): Promise<void>;
  createToken(tokenHash: string, userId: string, expiresAt: Date): Promise<void>;
  findActiveTokenUser(tokenHash: string): Promise<string | null>;
  deleteToken(tokenHash: string): Promise<void>;

  // Cart
  getCartDishes(userId: string): Promise<(Dish & { quantity: number })[]>;
  getCartItemQuantity(userId: string, dishId: string): Promise<number | null>;
  getOtherCartRestaurantName(userId: string, restaurantId: string): Promise<string | null>;
  upsertCartItem(userId: string, dishId: string, quantity: number): Promise<void>;
  deleteCartItem(userId: string, dishId: string): Promise<void>;
  clearCart(userId: string): Promise<void>;

  // Confirmations
  deleteUnusedConfirmations(userId: string): Promise<void>;
  createConfirmation(conf: NewConfirmation): Promise<void>;
  getConfirmation(id: string, userId: string): Promise<ConfirmationRow | null>;
  markConfirmationUsed(id: string): Promise<boolean>;

  // Orders
  createOrder(order: NewOrder): Promise<OrderRow>;
  advanceOrders(stepSeconds: number, userId?: string): Promise<void>;
  listOrders(userId: string, orderId?: string, limit?: number): Promise<OrderRow[]>;
  cancelOrderIfAllowed(userId: string, orderId: string): Promise<OrderRow | null>;
  backdateOrder(orderId: string, seconds: number): Promise<void>;

  // Chat sessions
  getChatSession(userId: string): Promise<Conversation | null>;
  saveChatSession(userId: string, state: Conversation): Promise<void>;
}

export interface Db extends Queryable {
  readonly kind: 'mongo' | 'postgres' | 'pglite';
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export const isMongoUrl = (url: string) => /^mongodb(?:\+srv)?:\/\//i.test(url);

/**
 * MongoDB when DATABASE_URL / MONGODB_URI is a mongodb:// or mongodb+srv:// URL,
 * Postgres when it is a postgres:// URL, otherwise embedded Postgres (PGlite).
 */
export async function openDb(config: Pick<Config, 'databaseUrl' | 'mongoDbName' | 'pgliteDir'>): Promise<Db> {
  if (isMongoUrl(config.databaseUrl)) {
    const { openMongoDb } = await import('./db-mongo.ts');
    return openMongoDb(config.databaseUrl, config.mongoDbName);
  }
  const { openPgDb } = await import('./db-pg.ts');
  return openPgDb(config);
}
