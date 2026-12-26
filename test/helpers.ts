import { connectMcp } from '../src/agent/tools.ts';
import { startServer } from '../src/app.ts';
import { loadConfig, type Config } from '../src/config.ts';

export const testConfig = (over: Partial<Config> = {}): Config => ({
  ...loadConfig(),
  port: 0,
  databaseUrl: process.env.TEST_DATABASE_URL ?? '',
  pgliteDir: '',
  simStepSeconds: 3600,
  llm: { apiKey: '', baseUrl: '', model: '', priceInPerM: 0, priceOutPerM: 0 },
  ...over,
});

export type App = Awaited<ReturnType<typeof startServer>>;

export async function newUser(app: App, profile: object = {}) {
  const res = await fetch(`${app.url}/api/eval/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profile),
  });
  const { token } = await res.json();
  const api = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const r = await fetch(`${app.url}/api${path}`, {
      method: init.method ?? (init.body ? 'POST' : 'GET'),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
    return { status: r.status, body: r.status === 204 ? null : await r.json() };
  };
  const chat = async (message: string) => {
    const r = await fetch(`${app.url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message }),
    });
    const events = (await r.text()).split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
    return {
      events,
      reply: events.filter((e) => e.type === 'text').map((e) => e.delta).join(''),
      done: events.find((e) => e.type === 'done'),
    };
  };
  return { token, api, chat, mcp: await connectMcp(`${app.url}/mcp`, token) };
}
