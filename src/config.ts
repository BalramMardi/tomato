import 'dotenv/config';

export type RunMode = 'api' | 'worker' | 'all';
export type LlmProvider = 'none' | 'openai' | 'gemini';

function parseLlmProvider(
  value: string | undefined,
  openAiApiKey: string | undefined,
): LlmProvider {
  if (value === undefined || value.trim() === '') {
    return openAiApiKey ? 'openai' : 'none';
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'none' || normalized === 'openai' || normalized === 'gemini') {
    return normalized;
  }
  throw new Error(
    `Invalid LLM_PROVIDER "${value}". Expected one of: none, openai, gemini.`,
  );
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value === '') return defaultValue;
  return value.toLowerCase() === 'true' || value === '1';
}

function parseIntEnv(value: string | undefined, defaultValue: number): number {
  if (value === undefined || value === '') return defaultValue;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

function parseFloatEnv(value: string | undefined, defaultValue: number): number {
  if (value === undefined || value === '') return defaultValue;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

function parseMode(): RunMode {
  const modeArg = process.argv.find((arg) => arg.startsWith('--mode='));
  const raw = (modeArg ? modeArg.split('=')[1] : process.env.MODE || 'all').toLowerCase();
  if (raw === 'api' || raw === 'worker' || raw === 'all') return raw;
  return 'all';
}

export interface Config {
  port: number;
  nodeEnv: string;
  mode: RunMode;
  jwtSecret: string;
  jwtExpiresInSeconds: number;
  databaseUrl: string | undefined;
  redisUrl: string | undefined;
  sqlitePath: string;
  enableEvalHooks: boolean;
  paymentWebhookSecret: string;
  webhookToleranceSeconds: number;
  locationOfflineThresholdMs: number;
  locationSweepIntervalMs: number;
  offerTtlSeconds: number;
  dispatchRadiusKm: number;
  dispatchPollIntervalMs: number;
  batchMaxPickupDistanceKm: number;
  batchMaxDetourRatio: number;
  baseDeliveryFee: number;
  defaultCityLat: number;
  defaultCityLng: number;
  rateLimitEnabled: boolean;
  rateLimitWindowMs: number;
  rateLimitDefaultMax: number;
  rateLimitLocationMax: number;
  rateLimitEvalMax: number;
  llmProvider: LlmProvider;
  openAiApiKey: string | undefined;
  openAiModel: string;
  geminiApiKey: string | undefined;
  geminiModel: string;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const openAiApiKey =
    'openAiApiKey' in overrides
      ? overrides.openAiApiKey
      : process.env.OPENAI_API_KEY || undefined;
  const geminiApiKey =
    'geminiApiKey' in overrides
      ? overrides.geminiApiKey
      : process.env.GEMINI_API_KEY || undefined;
  const llmProvider =
    overrides.llmProvider !== undefined
      ? parseLlmProvider(overrides.llmProvider, openAiApiKey)
      : parseLlmProvider(process.env.LLM_PROVIDER, openAiApiKey);

  return {
    port: parseIntEnv(process.env.PORT, 3000),
    nodeEnv: process.env.NODE_ENV || 'development',
    mode: parseMode(),
    jwtSecret: process.env.JWT_SECRET || 'tomato_dev_jwt_secret_change_in_production_32bytes',
    jwtExpiresInSeconds: parseIntEnv(process.env.JWT_EXPIRES_IN_SECONDS, 86400),
    databaseUrl: process.env.DATABASE_URL || undefined,
    redisUrl: process.env.REDIS_URL || undefined,
    sqlitePath: process.env.SQLITE_PATH || './data/tomato.db',
    enableEvalHooks: parseBool(process.env.ENABLE_EVAL_HOOKS, false),
    paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || '',
    webhookToleranceSeconds: parseIntEnv(process.env.WEBHOOK_TOLERANCE_SECONDS, 300),
    locationOfflineThresholdMs: parseIntEnv(process.env.LOCATION_OFFLINE_THRESHOLD_MS, 60_000),
    locationSweepIntervalMs: parseIntEnv(process.env.LOCATION_SWEEP_INTERVAL_MS, 5_000),
    offerTtlSeconds: parseIntEnv(process.env.OFFER_TTL_SECONDS, 30),
    dispatchRadiusKm: parseFloatEnv(process.env.DISPATCH_RADIUS_KM, 10),
    dispatchPollIntervalMs: parseIntEnv(process.env.DISPATCH_POLL_INTERVAL_MS, 150),
    batchMaxPickupDistanceKm: parseFloatEnv(process.env.BATCH_MAX_PICKUP_DISTANCE_KM, 1.5),
    batchMaxDetourRatio: parseFloatEnv(process.env.BATCH_MAX_DETOUR_RATIO, 1.35),
    baseDeliveryFee: parseFloatEnv(process.env.BASE_DELIVERY_FEE, 35),
    defaultCityLat: parseFloatEnv(process.env.DEFAULT_CITY_LAT, 12.9716),
    defaultCityLng: parseFloatEnv(process.env.DEFAULT_CITY_LNG, 77.5946),
    rateLimitEnabled: parseBool(process.env.RATE_LIMIT_ENABLED, true),
    rateLimitWindowMs: parseIntEnv(process.env.RATE_LIMIT_WINDOW_MS, 60_000),
    rateLimitDefaultMax: parseIntEnv(process.env.RATE_LIMIT_DEFAULT_MAX, 5_000),
    rateLimitLocationMax: parseIntEnv(process.env.RATE_LIMIT_LOCATION_MAX, 10_000),
    rateLimitEvalMax: parseIntEnv(process.env.RATE_LIMIT_EVAL_MAX, 1_000),
    openAiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    geminiModel: process.env.GEMINI_MODEL || 'gemini-3.8-flash',
    ...overrides,
    llmProvider,
    openAiApiKey,
    geminiApiKey,
  };
}
