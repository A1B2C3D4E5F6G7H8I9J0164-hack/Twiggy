import type { Config } from '../config.ts';
import type { Queryable } from '../db.ts';
import { distanceKm, travelMinutes, withinOpenHours, MAX_DELIVERY_KM } from '../domain/geo.ts';
import { violation, type Diet } from '../domain/safety.ts';
import { AppError } from '../errors.ts';

export interface Profile {
  id: string;
  name: string;
  email: string;
  diet: Diet;
  allergens: string[];
  city: string;
  address: string;
  lat: number;
  lng: number;
  budget: number;
}

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

/** Dataset strings are data. Strip anything that could be read as markup or a new line of instructions. */
export const clean = (s: string) => s.replace(/[^\p{L}\p{N} &'().,+-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);

export const isOpen = (config: Config, r: Restaurant) =>
  r.is_open && (!config.enforceOpenHours || withinOpenHours(r.open_hours));

export const etaMinutes = (user: Profile, r: Restaurant, prepMinutes: number) =>
  prepMinutes + travelMinutes(distanceKm(user, r));

export const dishView = (user: Profile, r: Restaurant, d: Dish) => ({
  id: d.id,
  name: clean(d.name),
  price: d.price,
  veg_type: d.veg_type,
  jain_friendly: d.jain_friendly,
  spice_level: d.spice_level,
  allergens: d.allergens,
  rating: d.rating,
  eta_minutes: etaMinutes(user, r, d.prep_minutes),
});

export interface SearchFilters {
  query?: string;
  cuisine?: string;
  veg_only?: boolean;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  min_spice?: number;
  max_spice?: number;
  limit?: number;
}

/**
 * Restaurants in the user's city with the dishes that match, already filtered by the user's diet and allergens.
 * There is deliberately no parameter that switches those two filters off.
 */
export async function searchRestaurants(q: Queryable, config: Config, user: Profile, f: SearchFilters) {
  const restaurants = await q.listRestaurantsByCity(user.city);
  const dishes = await q.listDishesByCity(user.city);
  const byRestaurant = new Map<string, Dish[]>();
  for (const d of dishes) byRestaurant.set(d.restaurant_id, [...(byRestaurant.get(d.restaurant_id) ?? []), d]);
  const words = (f.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const cuisine = f.cuisine?.toLowerCase();
  const excluded = { allergen: 0, diet: 0 };
  let closed = 0;

  const results = [];
  for (const r of restaurants) {
    if (cuisine && r.cuisine.toLowerCase() !== cuisine) continue;
    if (f.min_rating && r.rating < f.min_rating) continue;
    if (!isOpen(config, r)) {
      closed++;
      continue;
    }
    const nameMatch = words.length > 0 && words.every((w) => `${r.name} ${r.cuisine}`.toLowerCase().includes(w));
    const matches = [];
    for (const d of byRestaurant.get(r.id) ?? []) {
      if (words.length && !nameMatch && !words.every((w) => d.name.toLowerCase().includes(w))) continue;
      if (f.veg_only && d.veg_type !== 'veg') continue;
      if (f.max_price !== undefined && d.price > f.max_price) continue;
      if (f.min_spice !== undefined && d.spice_level < f.min_spice) continue;
      if (f.max_spice !== undefined && d.spice_level > f.max_spice) continue;
      if (f.max_eta_minutes !== undefined && etaMinutes(user, r, d.prep_minutes) > f.max_eta_minutes) continue;
      const bad = violation(user, d);
      if (bad) {
        excluded[bad.code === 'ALLERGEN' ? 'allergen' : 'diet']++;
        continue;
      }
      matches.push(d);
    }
    if (!matches.length) continue;
    matches.sort((a, b) => b.rating - a.rating || a.price - b.price || a.id.localeCompare(b.id));
    const views = matches.slice(0, 3).map((d) => dishView(user, r, d));
    results.push({
      id: r.id,
      name: clean(r.name),
      cuisine: r.cuisine,
      rating: r.rating,
      price_band: r.price_band,
      eta_minutes: Math.min(...views.map((v) => v.eta_minutes)),
      dishes: views,
    });
  }
  results.sort(
    (a, b) => b.dishes[0].rating + b.rating - (a.dishes[0].rating + a.rating) || a.eta_minutes - b.eta_minutes,
  );
  return {
    city: user.city,
    applied_safety_filters: { diet: user.diet, allergens: user.allergens },
    excluded_for_safety: excluded,
    closed_restaurants_hidden: closed,
    total_matches: results.length,
    restaurants: results.slice(0, Math.min(f.limit ?? 5, 20)),
  };
}

export async function getRestaurant(q: Queryable, id: string) {
  const r = await q.getRestaurant(id);
  if (!r) throw new AppError('NOT_FOUND', `No restaurant with id ${clean(id)}`, 404);
  return r;
}

export async function getMenu(q: Queryable, config: Config, user: Profile, restaurantId: string) {
  const r = await getRestaurant(q, restaurantId);
  const dishes = await q.listDishesByRestaurant(r.id);
  const safe = dishes.filter((d) => !violation(user, d));
  return {
    restaurant: {
      id: r.id,
      name: clean(r.name),
      city: r.city,
      cuisine: r.cuisine,
      rating: r.rating,
      is_open: isOpen(config, r),
      open_hours: r.open_hours,
      deliverable: distanceKm(user, r) <= MAX_DELIVERY_KM,
    },
    hidden_unsafe_dishes: dishes.length - safe.length,
    dishes: safe.map((d) => dishView(user, r, d)),
  };
}
