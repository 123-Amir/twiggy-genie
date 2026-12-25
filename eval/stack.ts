import type { AddressInfo } from 'node:net';
import { createMcpHttpServer } from '../mcp-server/src/app.js';
import { loadConfig as mcpConfig } from '../mcp-server/src/config.js';
import { loadConfig } from '../src/config.js';
import { createDb } from '../src/db.js';
import { buildApp } from '../src/http/app.js';
import { seed } from '../src/seed/seed.js';

export const EVAL_SECRET = 'twiggy-eval-fixed-secret-not-for-production-use';
export const DEFAULT_CLOCK = '2026-12-21T12:30:00+05:30';
export const subject = (token: string) => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).sub as string;

/** A real PostgreSQL database, Commerce API and MCP server, reset and reseeded. */
export async function startEvalStack(clockIso = DEFAULT_CLOCK) {
  const url = process.env.EVAL_DATABASE_URL ?? 'postgresql://twiggy:twiggy@localhost:5432/twiggy_eval';
  const name = new URL(url).pathname.slice(1);
  if (!name.endsWith('_eval') && !name.endsWith('_test')) {
    throw new Error(`Refusing to run: the evaluation wipes all users, so the database name must end in _eval or _test (got "${name}")`);
  }
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: url, JWT_SECRET: EVAL_SECRET, EVAL_ENDPOINT_ENABLED: 'true',
    RATE_LIMIT_PER_MINUTE: '1000000', TRAVEL_SPEED_KMH: '20',
  });
  const db = createDb(url);
  const clock = { now: new Date(clockIso) };
  const ctx = { db, config, now: () => clock.now };
  await db.$executeRawUnsafe('TRUNCATE "User" CASCADE');
  const seeded = await seed(db);
  const api = buildApp(ctx);
  const apiUrl = await api.listen({ port: 0, host: '127.0.0.1' });
  const mcp = createMcpHttpServer(mcpConfig({ COMMERCE_API_URL: apiUrl }));
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
  const mcpUrl = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`;

  async function evalToken(profile: object) {
    const res = await fetch(`${apiUrl}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) });
    if (!res.ok) throw new Error(`POST /api/eval/token rejected ${JSON.stringify(profile)}: ${res.status} ${await res.text()}`);
    return ((await res.json()) as { token: string }).token;
  }
  async function rest(token: string | null, method: string, path: string, body?: unknown) {
    const res = await fetch(`${apiUrl}${path}`, {
      method, headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }
  const close = async () => {
    mcp.closeAllConnections();
    await new Promise((r) => mcp.close(r));
    await api.close();
    await db.$disconnect();
  };
  return { ctx, db, config, clock, apiUrl, mcpUrl, evalToken, rest, close, seeded, databaseName: name };
}
export type EvalStack = Awaited<ReturnType<typeof startEvalStack>>;
