import { z } from 'zod';

const list = z.string().default('').transform((s) => s.split(',').map((v) => v.trim()).filter(Boolean));

const Env = z.object({
  COMMERCE_API_URL: z.url({ protocol: /^https?$/ }),
  PORT: z.coerce.number().int().default(3001),
  HOST: z.string().default('127.0.0.1'),
  /** Browser origins allowed to call /mcp. Requests without an Origin header are not affected. */
  ALLOWED_ORIGINS: list,
  /** Public host names served (without port). Empty means localhost only. */
  ALLOWED_HOSTS: list,
  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
});

export type Config = z.infer<typeof Env>;
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => Env.parse(env);
