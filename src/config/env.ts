import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3001),
  DATABASE_URL: z.string().url(),
  DATABASE_SSL: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  REDIS_URL: z.string().url(),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(10),
  JWT_SECRET: z.string().min(32),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1),
  EVAL_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
});

export type AppConfig = z.infer<typeof envSchema>;

export function readConfig(input: NodeJS.ProcessEnv = process.env): AppConfig {
  return parse(envSchema, input);
}

// Migrations and admin seeding only need the database, not the app secrets.
export function readDatabaseConfig(input: NodeJS.ProcessEnv = process.env) {
  return parse(envSchema.pick({ DATABASE_URL: true, DATABASE_SSL: true }), input);
}

function parse<T extends z.ZodTypeAny>(schema: T, input: NodeJS.ProcessEnv): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new Error(`Invalid environment configuration: ${result.error.issues.map((issue) => issue.path.join('.') + ' ' + issue.message).join('; ')}`);
  }
  return result.data;
}
