import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Db, Queryable } from '../db.ts';
import { DIETS, ALLERGENS, normalizeAllergen } from '../domain/safety.ts';
import { AppError } from '../errors.ts';
import type { Profile } from './catalog.ts';

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const TOKEN_DAYS = 30;

const allergen = z.string().transform((s, ctx) => {
  const a = normalizeAllergen(s);
  if (a) return a;
  // Refuse rather than silently drop an allergy we can't enforce.
  ctx.addIssue({ code: 'custom', message: `Unknown allergen "${s.slice(0, 30)}". Supported: ${ALLERGENS.join(', ')}` });
  return z.NEVER;
});

export const profileSchema = z.object({
  diet: z.enum(DIETS),
  allergens: z.array(allergen).transform((a) => [...new Set(a)].sort()),
  city: z.string().min(1).max(40),
  address: z.string().min(3).max(200),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  budget: z.number().int().positive().max(100000),
});

export const signupSchema = z.object({
  email: z.email().max(200),
  password: z.string().min(8).max(200),
  name: z.string().min(1).max(60),
});

export async function cityCentre(q: Queryable, city: string) {
  const row = await q.cityCentre(city);
  if (!row) throw new AppError('UNKNOWN_CITY', 'We do not deliver in that city yet');
  return row;
}

export async function getProfile(q: Queryable, userId: string): Promise<Profile> {
  const u = await q.getUserProfile(userId);
  if (!u) throw new AppError('UNAUTHORIZED', 'Unknown user', 401);
  return u;
}

interface NewUser {
  email: string;
  password: string;
  name: string;
  diet?: string;
  allergens?: string[];
  city?: string;
  budget?: number;
}

export async function createUser(db: Db, input: NewUser) {
  const centre = await cityCentre(db, input.city ?? 'Bengaluru');
  const p = profileSchema.parse({
    diet: input.diet ?? 'nonveg',
    allergens: input.allergens ?? [],
    city: centre.city,
    address: `Central ${centre.city}`,
    lat: centre.lat,
    lng: centre.lng,
    budget: input.budget ?? 500,
  });
  const salt = randomBytes(16);
  const hash = `${salt.toString('hex')}:${(await scryptAsync(input.password, salt, 32)).toString('hex')}`;
  const id = `usr_${randomBytes(9).toString('base64url')}`;
  const created = await db.createUser({
    id,
    email: input.email.toLowerCase(),
    password_hash: hash,
    name: input.name,
    ...p,
  });
  if (!created) throw new AppError('EMAIL_TAKEN', 'That email is already registered', 409);
  return id;
}

export async function updateProfile(db: Db, userId: string, patch: unknown) {
  const changes = profileSchema.partial().parse(patch);
  const current = await getProfile(db, userId);
  const next = { ...current, ...changes };
  if (changes.city) {
    const centre = await cityCentre(db, changes.city);
    next.city = centre.city;
    // Moving city without giving coordinates resets the pin to the new city's centre.
    if (changes.lat === undefined || changes.lng === undefined) {
      next.lat = centre.lat;
      next.lng = centre.lng;
      if (changes.city !== current.city && !changes.address) next.address = `Central ${centre.city}`;
    }
  }
  await db.updateUserProfile(userId, {
    diet: next.diet,
    allergens: next.allergens,
    city: next.city,
    address: next.address,
    lat: next.lat,
    lng: next.lng,
    budget: next.budget,
  });
  return getProfile(db, userId);
}

export async function issueToken(db: Queryable, userId: string) {
  const token = `tg_${randomBytes(32).toString('base64url')}`;
  await db.createToken(sha256(token), userId, new Date(Date.now() + TOKEN_DAYS * 86400_000));
  return token;
}

export async function userForToken(db: Queryable, token: string | undefined) {
  if (!token) return null;
  return db.findActiveTokenUser(sha256(token));
}

export const revokeToken = (db: Queryable, token: string) => db.deleteToken(sha256(token));

export async function login(db: Db, email: string, password: string) {
  const u = await db.getUserCredentials(email);
  // Hash even for unknown emails so response time doesn't reveal which accounts exist.
  const [salt, expected] = (u?.password_hash ?? `${'0'.repeat(32)}:${'0'.repeat(64)}`).split(':');
  const actual = await scryptAsync(password, Buffer.from(salt, 'hex'), 32);
  if (!u || !timingSafeEqual(actual, Buffer.from(expected, 'hex'))) {
    throw new AppError('BAD_CREDENTIALS', 'Wrong email or password', 401);
  }
  return u.id;
}
