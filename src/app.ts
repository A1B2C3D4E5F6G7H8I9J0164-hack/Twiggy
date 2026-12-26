import express, { type NextFunction, type Request, type Response } from 'express';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { loadConfig, type Config } from './config.ts';
import { openDb } from './db.ts';
import { seed } from './seed.ts';
import { AppError } from './errors.ts';
import { apiRoutes, readToken } from './api/routes.ts';
import { userForToken } from './services/auth.ts';
import { advanceOrders } from './services/orders.ts';
import { buildMcpServer } from './mcp/server.ts';

export async function startServer(config: Config = loadConfig()) {
  const db = await openDb(config);
  await seed(db);

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'",
    });
    next();
  });
  app.use(express.json({ limit: '32kb' }));

  app.get('/healthz', (_req, res) => res.json({ ok: true }));

  // Stateless Streamable HTTP: a fresh server per request, bound to the token's user.
  app.post('/mcp', async (req, res) => {
    // Bearer only: a browser cookie is never accepted here.
    const userId = req.headers.authorization ? await userForToken(db, readToken(req)) : null;
    if (!userId) {
      res.status(401).set('WWW-Authenticate', 'Bearer realm="twiggy"').json({
        jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Missing or invalid bearer token' },
      });
      return;
    }
    const server = buildMcpServer(db, config, userId);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', (_req, res) => {
    res.status(405).set('Allow', 'POST').json({
      jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed: this server is stateless, use POST' },
    });
  });

  let port = config.port;
  app.use('/api', apiRoutes(db, config, () => `http://127.0.0.1:${port}/mcp`));
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return res.end();
    if (err instanceof AppError) return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    if (err instanceof z.ZodError) {
      const message = err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
      return res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
    }
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'BAD_JSON', message: 'Invalid JSON' } });
    console.error(err);
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong' } });
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
    const s = app.listen(config.port, () => resolve(s));
    s.once('error', reject);
  });
  port = (server.address() as AddressInfo).port;

  const ticker = setInterval(() => advanceOrders(db, config).catch((e) => console.error('simulator', e)), 2000);
  ticker.unref();

  return {
    url: `http://127.0.0.1:${port}`,
    db,
    config,
    async close() {
      clearInterval(ticker);
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await db.close();
    },
  };
}
