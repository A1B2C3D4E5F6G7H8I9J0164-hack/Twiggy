import express, { type NextFunction, type Request, type Response } from 'express';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { AppError } from '../errors.ts';
import { DIETS } from '../domain/safety.ts';
import * as auth from '../services/auth.ts';
import { getMenu, searchRestaurants } from '../services/catalog.ts';
import { addToCart, clearCart, viewCart } from '../services/cart.ts';
import { placeOrder, previewOrder } from '../services/checkout.ts';
import { cancelOrder, listOrders } from '../services/orders.ts';
import { runTurn, type ChatEvent } from '../agent/genie.ts';
import { emptyConversation, loadConversation, saveConversation } from '../agent/state.ts';

const COOKIE = 'tg_session';

export interface Session {
  userId: string;
  token: string;
}

export function readToken(req: Request) {
  const bearer = req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (bearer) return bearer;
  return req.headers.cookie?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`))?.[1];
}

export function rateLimit(max: number, windowMs = 60_000) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, _res: Response, next: NextFunction) => {
    const now = Date.now();
    if (hits.size > 10_000) hits.clear();
    const key = req.ip ?? '?';
    const e = hits.get(key);
    if (!e || e.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++e.n > max) return next(new AppError('RATE_LIMITED', 'Too many attempts, try again shortly', 429));
    next();
  };
}

export function sse(res: Response) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  });
  return (data: unknown) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
  };
}

export function apiRoutes(db: Db, config: Config, mcpUrl: () => string) {
  const api = express.Router();
  const busy = new Set<string>();

  const setSession = async (res: Response, userId: string) => {
    const token = await auth.issueToken(db, userId);
    res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: config.secureCookies, maxAge: 30 * 86400_000 });
  };

  // Cross-site pages must not be able to act with the visitor's cookie.
  api.use((req, _res, next) => {
    const origin = req.headers.origin;
    const originUrl = origin ? new URL(origin) : null;
    const allowed = originUrl && (originUrl.host === req.headers.host || config.allowedOrigins.includes(originUrl.origin));
    if (req.method !== 'GET' && !req.headers.authorization && originUrl && !allowed) {
      return next(new AppError('BAD_ORIGIN', 'Cross-origin request refused', 403));
    }
    next();
  });

  api.post('/auth/signup', rateLimit(20), async (req, res) => {
    const account = auth.signupSchema.parse(req.body);
    const extra = z
      .object({ city: z.string().optional(), diet: z.enum(DIETS).optional(), allergens: z.array(z.string()).optional(), budget: z.number().optional() })
      .parse(req.body);
    const userId = await auth.createUser(db, { ...account, ...extra });
    await setSession(res, userId);
    res.status(201).json(await auth.getProfile(db, userId));
  });

  api.post('/auth/login', rateLimit(20), async (req, res) => {
    const { email, password } = z.object({ email: z.string().max(200), password: z.string().max(200) }).parse(req.body);
    const userId = await auth.login(db, email, password);
    await setSession(res, userId);
    res.json(await auth.getProfile(db, userId));
  });

  api.post('/eval/token', rateLimit(120), async (req, res) => {
    if (!config.evalTokenEnabled) throw new AppError('DISABLED', 'The eval token endpoint is disabled', 404);
    const p = z
      .object({
        diet: z.enum(DIETS).default('nonveg'),
        allergens: z.array(z.string()).default([]),
        city: z.string().default('Bengaluru'),
        budget: z.number().int().positive().default(500),
      })
      .parse(req.body ?? {});
    const userId = await auth.createUser(db, {
      ...p,
      email: `eval-${randomBytes(9).toString('hex')}@eval.invalid`,
      password: randomBytes(24).toString('base64url'),
      name: 'Eval user',
    });
    res.json({ token: await auth.issueToken(db, userId) });
  });

  api.get('/cities', async (_req, res) => {
    res.json(await db.listCities());
  });

  // Everything below belongs to the signed-in user.
  api.use(async (req, res, next) => {
    const token = readToken(req);
    const userId = await auth.userForToken(db, token);
    if (!userId) return next(new AppError('UNAUTHORIZED', 'Sign in first', 401));
    res.locals.session = { userId, token } as Session;
    next();
  });
  const me = (res: Response) => (res.locals.session as Session).userId;
  const profile = (res: Response) => auth.getProfile(db, me(res));

  api.post('/auth/logout', async (_req, res) => {
    await auth.revokeToken(db, (res.locals.session as Session).token);
    res.clearCookie(COOKIE).status(204).end();
  });
  api.get('/me', async (_req, res) => res.json(await profile(res)));
  api.put('/profile', async (req, res) => res.json(await auth.updateProfile(db, me(res), req.body)));
  api.post('/tokens', async (_req, res) => res.status(201).json({ token: await auth.issueToken(db, me(res)) }));

  api.get('/restaurants', async (req, res) => {
    const num = z.coerce.number().optional();
    const bool = z.enum(['true', 'false']).transform((v) => v === 'true').optional();
    const filters = z
      .object({
        query: z.string().optional(), cuisine: z.string().optional(), veg_only: bool, max_price: num,
        min_rating: num, max_eta_minutes: num, min_spice: num, max_spice: num, limit: num,
      })
      .parse(req.query);
    res.json(await searchRestaurants(db, config, await profile(res), filters));
  });
  api.get('/restaurants/:id/menu', async (req, res) =>
    res.json(await getMenu(db, config, await profile(res), String(req.params.id))));

  api.get('/cart', async (_req, res) => res.json(await viewCart(db, config, await profile(res))));
  api.post('/cart', async (req, res) => {
    const input = z
      .object({ dish_id: z.string(), quantity: z.number().int().optional(), mode: z.enum(['add', 'set']).optional(), replace_cart: z.boolean().optional() })
      .parse(req.body);
    res.json(await addToCart(db, config, me(res), input));
  });
  api.delete('/cart', async (_req, res) => {
    await clearCart(db, me(res));
    res.status(204).end();
  });

  api.post('/orders/preview', async (req, res) => {
    const { acknowledged_total } = z.object({ acknowledged_total: z.number().optional() }).parse(req.body ?? {});
    res.json(await previewOrder(db, config, me(res), acknowledged_total));
  });
  api.post('/orders', async (req, res) => {
    const { confirmation_id } = z.object({ confirmation_id: z.string() }).parse(req.body);
    res.status(201).json(await placeOrder(db, config, me(res), confirmation_id));
  });
  api.get('/orders', async (_req, res) => res.json(await listOrders(db, config, me(res))));
  api.get('/orders/events', async (req, res) => {
    const userId = me(res);
    const send = sse(res);
    const seen = new Map<string, string>();
    let first = true;
    const tick = async () => {
      try {
        for (const o of await listOrders(db, config, userId)) {
          if (seen.get(o.order_id) !== o.status) {
            send({ type: first ? 'snapshot' : 'status', order: o });
            seen.set(o.order_id, o.status);
          }
        }
        first = false;
        res.write(': ping\n\n');
      } catch (err) {
        console.error('order stream', err);
      }
    };
    await tick();
    const timer = setInterval(tick, 2000);
    req.on('close', () => clearInterval(timer));
  });
  api.get('/orders/:id', async (req, res) =>
    res.json((await listOrders(db, config, me(res), String(req.params.id)))[0]));
  api.post('/orders/:id/cancel', async (req, res) =>
    res.json(await cancelOrder(db, config, me(res), String(req.params.id))));

  api.get('/chat', async (_req, res) => res.json((await loadConversation(db, me(res))).history));
  api.delete('/chat', async (_req, res) => {
    await saveConversation(db, me(res), emptyConversation());
    res.status(204).end();
  });
  api.post('/chat', rateLimit(300), async (req, res) => {
    const { message } = z.object({ message: z.string().trim().min(1).max(1000) }).parse(req.body);
    const { userId, token } = res.locals.session as Session;
    // One turn at a time per user, so two "yes" messages cannot race.
    if (busy.has(userId)) throw new AppError('BUSY', 'Still working on your last message', 409);
    busy.add(userId);
    const send = sse(res) as (e: ChatEvent | { type: 'error'; message: string }) => void;
    try {
      await runTurn({ db, config, userId, token, mcpUrl: mcpUrl(), emit: send }, message);
    } catch (err) {
      console.error('chat turn failed', err);
      send({ type: 'error', message: 'Something went wrong. Please try again.' });
    } finally {
      busy.delete(userId);
      res.end();
    }
  });

  return api;
}
