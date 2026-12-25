import { z } from 'zod';

const bool = z.enum(['true', 'false']).default('false').transform((v) => v === 'true');
const optionalKey = z.string().trim().optional().transform((value) => value || undefined);

const Env = z.object({
  COMMERCE_API_URL: z.url({ protocol: /^https?$/ }),
  MCP_URL: z.url({ protocol: /^https?$/ }),
  LLM_PROVIDER: z.enum(['anthropic', 'gemini']).default('anthropic'),
  ANTHROPIC_API_KEY: optionalKey,
  GEMINI_API_KEY: optionalKey,
  GENIE_MODEL: z.string().min(1).optional(),
  GEMINI_MODEL: z.string().min(1).optional(),
  PORT: z.coerce.number().int().default(3002),
  HOST: z.string().default('127.0.0.1'),
  /** Lets the demo page create throwaway users through the Commerce eval endpoint. */
  GENIE_DEMO: bool,
  MAX_TOOL_CALLS_PER_TURN: z.coerce.number().int().positive().default(8),
  MAX_HISTORY_MESSAGES: z.coerce.number().int().positive().default(40),
  CONVERSATION_TTL_MINUTES: z.coerce.number().int().positive().default(60),
});
export type Config = z.infer<typeof Env>;
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => Env.parse(env);
