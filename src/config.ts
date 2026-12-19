import { z } from 'zod';

// All secrets come from the environment — never hardcode them.
const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(8787),
  DATABASE_URL: z.string().min(1),
  // Comma-separated origins allowed to call the API with cookies (the Next.js site + admin).
  CORS_ORIGINS: z.string().default('http://localhost:3000'),
  // Used to hash IPs / tokens. Long random string.
  APP_SECRET: z.string().min(32),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:8787'),
  FRONTEND_BASE_URL: z.string().url().default('http://localhost:3000'),
  // Optional until wired up:
  FRONTEND_REVALIDATE_URL: z.string().url().optional(),
  FRONTEND_REVALIDATE_SECRET: z.string().optional(),
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
  SUPABASE_STORAGE_BUCKET: z.string().default('hotel-media'),
  WHATSAPP_PROVIDER: z.enum(['none', 'console', 'meta']).default('none'),
  // meta: the Cloud API access token from the Meta developer app
  WHATSAPP_API_KEY: z.string().optional(),
  // meta: "Phone number ID" shown next to the sending number in the Meta app's WhatsApp > API setup
  WHATSAPP_PHONE_NUMBER_ID: z.string().optional(),
  WHATSAPP_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v23.0'),
  // meta: App secret, used to check the X-Hub-Signature-256 header on webhooks (recommended)
  WHATSAPP_APP_SECRET: z.string().optional(),
  // The sending number in E.164 (+1555...). Used for the free "get my code on WhatsApp" link.
  WHATSAPP_BUSINESS_NUMBER: z.string().regex(/^\+[1-9]\d{7,14}$/).optional(),
  // click_to_chat: guest messages first and the code comes back as a free reply (no template, no charge).
  // template: code is pushed with an approved template (charged per message by Meta).
  WHATSAPP_REWARD_MODE: z.enum(['click_to_chat', 'template']).default('click_to_chat'),
  // Shared secret the provider's webhook URL must carry (?secret=...)
  WHATSAPP_WEBHOOK_SECRET: z.string().optional(),
  // Protects /internal/cron/* (called by Supabase pg_cron)
  CRON_SECRET: z.string().min(16).optional(),
  // Claude API for AI event extraction (optional; events can also be added by staff)
  ANTHROPIC_API_KEY: z.string().optional(),
  // Model that reads event pages. claude-haiku-5-5 is far cheaper if extraction quality holds up.
  EVENTS_AI_MODEL: z.string().default('claude-opus-5-5'),
  // A hotel's event sources are re-read once this many hours have passed since the last run.
  EVENTS_REFRESH_HOURS: z.coerce.number().int().min(1).default(72),
  // Hotels refreshed per cron call (keeps each call inside the edge function time limit).
  EVENTS_HOTELS_PER_RUN: z.coerce.number().int().min(1).max(50).default(5),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // Treat empty strings (e.g. `FOO=` in .env) as unset.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''));
  const parsed = Env.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}
