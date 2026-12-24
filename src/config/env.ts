import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(10),
  JWT_SECRET: z.string().min(32),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1),
  EVAL_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
});

export type AppConfig = z.infer<typeof envSchema>;

export function readConfig(input: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = envSchema.safeParse(input);
  if (!result.success) {
    throw new Error(`Invalid environment configuration: ${result.error.issues.map((issue) => issue.path.join('.') + ' ' + issue.message).join('; ')}`);
  }
  return result.data;
}
