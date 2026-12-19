import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['./test/global-setup.ts'],
    fileParallelism: false, // tests share one database
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://thehro:thehro@localhost:5432/thehro_test',
      APP_SECRET: 'test-secret-test-secret-test-secret-123',
      FRONTEND_BASE_URL: 'http://localhost:3000',
      PUBLIC_BASE_URL: 'http://api.test',
      WHATSAPP_WEBHOOK_SECRET: 'test-webhook-secret',
      CRON_SECRET: 'test-cron-secret-1234',
      WHATSAPP_REWARD_MODE: 'template',
    },
  },
});
