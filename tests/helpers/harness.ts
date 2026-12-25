import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHttpServer } from '../../mcp-server/src/app.js';
import { loadConfig as mcpConfig } from '../../mcp-server/src/config.js';
import { loadConfig } from '../../src/config.js';
import { createDb } from '../../src/db.js';
import { buildApp } from '../../src/http/app.js';
import { seed } from '../../src/seed/seed.js';

export const NOON = new Date('2026-12-21T12:30:00+05:30');
export const SECRET = 'test-secret-that-is-long-enough-000000';

export const subject = (token: string) =>
  JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).sub as string;

/** Real PostgreSQL, real Commerce API and real MCP server on random local ports. */
export async function startStack() {
  const url = process.env.TEST_DATABASE_URL ?? 'postgresql://twiggy:twiggy@localhost:5432/twiggy_test';
  if (!new URL(url).pathname.endsWith('_test')) throw new Error('Refusing to run: database name must end in _test');
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: url, JWT_SECRET: SECRET, EVAL_ENDPOINT_ENABLED: 'true', RATE_LIMIT_PER_MINUTE: '100000',
  });
  const db = createDb(url);
  const clock = { now: NOON };
  const ctx = { db, config, now: () => clock.now };
  await db.$executeRawUnsafe('TRUNCATE "User" CASCADE');
  await seed(db);
  const api = buildApp(ctx);
  const apiUrl = await api.listen({ port: 0, host: '127.0.0.1' });
  const mcp = createMcpHttpServer(mcpConfig({ COMMERCE_API_URL: apiUrl }));
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
  const mcpUrl = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`;
  const clients: Client[] = [];

  async function evalToken(profile: object = {}) {
    const res = await fetch(`${apiUrl}/api/eval/token`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ diet: 'nonveg', allergens: [], city: 'Bengaluru', ...profile }),
    });
    if (!res.ok) throw new Error(`eval token failed: ${res.status} ${await res.text()}`);
    return ((await res.json()) as { token: string }).token;
  }

  async function rest(token: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`${apiUrl}${path}`, {
      method,
      headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, body: text ? JSON.parse(text) : null };
  }

  async function connect(token: string) {
    const client = new Client({ name: 'security-test', version: '1' }, { versionNegotiation: { mode: 'legacy' } });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    clients.push(client);
    return async (name: string, args: Record<string, unknown> = {}) => {
      const res: any = await client.callTool({ name, arguments: args });
      const raw: string = res.content[0].text;
      let body = res.structuredContent;
      if (res.isError) { try { body = JSON.parse(raw).error; } catch { body = { code: 'INPUT', message: raw }; } }
      return { error: Boolean(res.isError), body, raw };
    };
  }

  async function close() {
    await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
    mcp.closeAllConnections();
    await new Promise((r) => mcp.close(r));
    await api.close();
    await db.$disconnect();
  }
  return { ctx, db, config, clock, apiUrl, mcpUrl, evalToken, rest, connect, close };
}
export type Stack = Awaited<ReturnType<typeof startStack>>;
