import type { Config } from './config.js';
import type { Db } from './db.js';

export interface Ctx {
  db: Db;
  config: Config;
  now: () => Date;
}

/** `session` = human in the web app; `mcp` = external client token; `agent` = Genie agent host. */
export type TokenKind = 'session' | 'mcp' | 'agent';
export interface Caller { userId: string; kind: TokenKind }
