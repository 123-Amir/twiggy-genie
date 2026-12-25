import { readFileSync } from 'node:fs';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { Genie, type GenieEvent } from './agent.js';
import type { Config } from './config.js';
import { redact } from './redact.js';
import { ConversationStore } from './state.js';

const Body = z.strictObject({ conversation_id: z.string().max(64).optional(), message: z.string().trim().min(1).max(2000) });
const Demo = z.strictObject({
  diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']), allergens: z.array(z.string()).default([]),
  city: z.string().max(50), budget: z.number().int().positive().optional(),
});
const Credentials = z.strictObject({ email: z.email().max(200), password: z.string().min(10).max(200) });
const Registration = z.strictObject({
  ...Credentials.shape,
  profile: z.strictObject({
    diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']),
    allergens: z.array(z.enum(['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'])).max(7).default([]),
    city: z.string().trim().min(1).max(50),
    budget: z.number().int().positive().max(1_000_000).optional(),
    address: z.string().trim().min(5).max(300),
  }),
});
const ProfilePatch = z.strictObject({
  diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']),
  allergens: z.array(z.enum(['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'])),
  city: z.string().trim().min(1).max(100),
  budget: z.number().int().positive().nullable(),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  address: z.string().trim().min(5).max(300),
}).partial().refine((value) => Object.keys(value).length > 0);

export function buildGenieApp(config: Pick<Config, 'COMMERCE_API_URL' | 'GENIE_DEMO' | 'CONVERSATION_TTL_MINUTES'>, genie: Genie, ui?: string) {
  const app = Fastify({ bodyLimit: 8 * 1024, logger: false });
  const store = new ConversationStore(config.CONVERSATION_TTL_MINUTES * 60_000);
  const page = ui ?? readFileSync(new URL('./ui.html', import.meta.url), 'utf8');
  const hits = new Map<string, { n: number; reset: number }>();

  async function whoami(token: string) {
    try {
      const res = await fetch(new URL('/api/auth/whoami', config.COMMERCE_API_URL), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
      return res.ok ? ((await res.json()) as { userId: string; kind: string }) : null;
    } catch { return null; }
  }
  /** Web sessions are traded for an MCP token server-side. The browser never needs to hold one. */
  async function mcpToken(token: string, kind: string) {
    if (kind === 'mcp') return token;
    const res = await fetch(new URL('/api/me/tokens', config.COMMERCE_API_URL), { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    return res.ok ? ((await res.json()) as { token: string }).token : null;
  }
  async function commerce(reply: FastifyReply, path: string, init: RequestInit) {
    let response: Response;
    try {
      response = await fetch(new URL(path, config.COMMERCE_API_URL), {
        ...init,
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      return reply.status(502).send({ error: 'Commerce API is unavailable' });
    }
    const text = await response.text();
    return reply.status(response.status).send(text ? JSON.parse(text) : undefined);
  }
  async function sessionToken(req: FastifyRequest, reply: FastifyReply) {
    const [scheme, token] = (req.headers.authorization ?? '').split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token) {
      reply.status(401).send({ error: 'Bearer session token required' });
      return null;
    }
    const who = await whoami(token);
    if (!who) {
      reply.status(401).send({ error: 'Invalid or expired session' });
      return null;
    }
    if (who.kind !== 'session') {
      reply.status(403).send({ error: 'A signed-in web session is required' });
      return null;
    }
    return token;
  }

  app.get('/', async (_req, reply) => reply.header('content-type', 'text/html; charset=utf-8')
    .header('content-security-policy', "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'")
    .send(page));
  app.get('/healthz', async () => ({ ok: true }));
  app.get('/config', async () => ({ demo: config.GENIE_DEMO }));

  app.post('/auth/register', async (req, reply) => {
    const body = Registration.safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: 'Invalid registration details' });
    return commerce(reply, '/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body.data),
    });
  });
  app.post('/auth/login', async (req, reply) => {
    const body = Credentials.safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: 'Invalid login details' });
    return commerce(reply, '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body.data),
    });
  });
  app.post('/auth/logout', async (req, reply) => {
    const token = await sessionToken(req, reply);
    if (!token) return;
    return commerce(reply, '/api/auth/logout', { method: 'POST', headers: { authorization: `Bearer ${token}` } });
  });
  app.get('/profile', async (req, reply) => {
    const token = await sessionToken(req, reply);
    if (!token) return;
    return commerce(reply, '/api/me', { method: 'GET', headers: { authorization: `Bearer ${token}` } });
  });
  app.patch('/profile', async (req, reply) => {
    const token = await sessionToken(req, reply);
    if (!token) return;
    const body = ProfilePatch.safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: 'Invalid profile changes' });
    return commerce(reply, '/api/me', {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body.data),
    });
  });
  app.get('/orders/:id/events', async (req, reply) => {
    const [scheme, token] = (req.headers.authorization ?? '').split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token) return reply.status(401).send({ error: 'Bearer token required' });
    const who = await whoami(token);
    if (!who || (who.kind !== 'mcp' && who.kind !== 'session')) return reply.status(401).send({ error: 'Invalid or expired token' });
    const orderId = z.string().min(1).max(64).parse((req.params as { id: string }).id);
    const abort = new AbortController();
    let upstream: Response;
    try {
      upstream = await fetch(new URL(`/api/orders/${encodeURIComponent(orderId)}/events`, config.COMMERCE_API_URL), {
        headers: { authorization: `Bearer ${token}` },
        signal: abort.signal,
      });
    } catch {
      return reply.status(502).send({ error: 'Order updates are unavailable' });
    }
    if (!upstream.ok || !upstream.body) {
      const text = await upstream.text();
      return reply.status(upstream.status || 502).send(text ? JSON.parse(text) : { error: 'Order updates are unavailable' });
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    let closed = false;
    const close = () => { closed = true; abort.abort(); };
    reply.raw.once('close', close);
    const reader = upstream.body.getReader();
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) reply.raw.write(value);
      }
    } catch {
      if (!closed) reply.raw.write(`event: error\ndata: ${JSON.stringify({ message: 'Order updates disconnected; reconnecting may help' })}\n\n`);
    } finally {
      reply.raw.off('close', close);
      await reader.cancel().catch(() => undefined);
      if (!reply.raw.writableEnded) reply.raw.end();
    }
  });

  if (config.GENIE_DEMO) {
    app.post('/demo-session', async (req, reply) => {
      const body = Demo.safeParse(req.body);
      if (!body.success) return reply.status(400).send({ error: 'Invalid profile' });
      const res = await fetch(new URL('/api/eval/token', config.COMMERCE_API_URL), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body.data),
      });
      return reply.status(res.ok ? 200 : 400).send(await res.json());
    });
  }

  app.post('/chat', async (req, reply) => {
    const [scheme, token] = (req.headers.authorization ?? '').split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token) return reply.status(401).send({ error: 'Bearer token required' });
    const who = await whoami(token);
    if (!who || (who.kind !== 'mcp' && who.kind !== 'session')) return reply.status(401).send({ error: 'Invalid or expired token' });
    const body = Body.safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: 'Invalid request' });

    const now = Date.now();
    const slot = hits.get(who.userId);
    if (!slot || slot.reset < now) hits.set(who.userId, { n: 1, reset: now + 60_000 });
    else if (++slot.n > 30) return reply.status(429).send({ error: 'Too many messages; slow down' });

    let state = body.data.conversation_id ? store.get(body.data.conversation_id, who.userId) : undefined;
    if (body.data.conversation_id && !state) return reply.status(404).send({ error: 'Unknown conversation' });
    if (!state) {
      const mcp = await mcpToken(token, who.kind);
      if (!mcp) return reply.status(502).send({ error: 'Could not start a Twiggy session' });
      state = store.create(who.userId, mcp);
    }
    const s = state;

    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const send = (e: GenieEvent | { type: 'conversation'; id: string }) => reply.raw.write(`data: ${redact(JSON.stringify(e), [s.token, token])}\n\n`);
    send({ type: 'conversation', id: s.id });
    // One turn at a time per conversation.
    const run = s.busy.then(async () => {
      try { for await (const e of genie.turn(s, body.data.message)) send(e); }
      catch (error) { console.error('Turn failed', error instanceof Error ? error.message : error); send({ type: 'error', message: 'Something went wrong.' }); send({ type: 'done' }); }
    });
    s.busy = run.catch(() => undefined);
    await run;
    reply.raw.end();
  });
  return app;
}
