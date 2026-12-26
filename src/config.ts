const num = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== '' && process.env[name] !== undefined ? v : fallback;
};

const PROVIDERS: Record<string, { baseUrl: string; model: string }> = {
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash' },
  groq: { baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', model: 'google/gemini-3.8-flash' },
};

export function loadConfig() {
  const preset = PROVIDERS[process.env.LLM_PROVIDER ?? ''];
  return {
    port: num('PORT', 3000),
    databaseUrl: process.env.DATABASE_URL || process.env.MONGODB_URI || '',
    mongoDbName: process.env.MONGODB_DB || '',
    pgliteDir: process.env.PGLITE_DIR ?? '.data/pg',
    confirmationTtlSeconds: num('CONFIRMATION_TTL_SECONDS', 300),
    simStepSeconds: num('SIM_STEP_SECONDS', 20),
    highValueLimit: 2000,
    enforceOpenHours: process.env.ENFORCE_OPEN_HOURS === 'true',
    evalTokenEnabled: process.env.EVAL_TOKEN_ENABLED !== 'false',
    secureCookies: process.env.NODE_ENV === 'production',
    allowedOrigins: (process.env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
    llm: {
      apiKey: process.env.LLM_API_KEY || '',
      baseUrl: process.env.LLM_BASE_URL || preset?.baseUrl || '',
      model: process.env.LLM_MODEL || preset?.model || '',
      priceInPerM: num('LLM_PRICE_IN_PER_M', 0),
      priceOutPerM: num('LLM_PRICE_OUT_PER_M', 0),
    },
  };
}

export type Config = ReturnType<typeof loadConfig>;
