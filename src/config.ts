import { z } from 'zod';

const bool = z.enum(['true', 'false']).default('false').transform((v) => v === 'true');

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default('0.0.0.0'),
  EVAL_ENDPOINT_ENABLED: bool,
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(60),
  TRAVEL_SPEED_KMH: z.coerce.number().positive().default(20),
  SIM_SPEED: z.coerce.number().positive().default(1),
  CONFIRMATION_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  /** Freezes the clock for tests and controlled demos only. */
  CLOCK_OVERRIDE: z.iso.datetime({ offset: true }).optional(),
  ALLOW_CLOCK_OVERRIDE: bool,
}).superRefine((env, ctx) => {
  // Fail at startup rather than silently running with the wrong time, or silently ignoring it.
  if (!env.CLOCK_OVERRIDE) return;
  if (env.NODE_ENV === 'production') {
    ctx.addIssue({ code: 'custom', path: ['CLOCK_OVERRIDE'], message: 'CLOCK_OVERRIDE is forbidden in production' });
  } else if (env.NODE_ENV !== 'test' && !env.ALLOW_CLOCK_OVERRIDE) {
    ctx.addIssue({ code: 'custom', path: ['CLOCK_OVERRIDE'], message: 'CLOCK_OVERRIDE needs ALLOW_CLOCK_OVERRIDE=true' });
  }
});

export type Config = z.infer<typeof Env>;
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => Env.parse(env);
