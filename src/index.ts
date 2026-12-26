import { startServer } from './app.ts';

const app = await startServer();
console.log(`Twiggy Genie on ${app.url}  (db: ${app.db.kind}, agent: ${app.config.llm.apiKey ? app.config.llm.model : 'offline planner'})`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => app.close().then(() => process.exit(0)));
}
