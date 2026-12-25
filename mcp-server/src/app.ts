import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { toNodeHandler } from '@modelcontextprotocol/node';
import {
  createMcpHandler, localhostAllowedHostnames, validateHostHeader,
} from '@modelcontextprotocol/server';
import { ApiError, createApi } from './api.js';
import type { Config } from './config.js';
import { buildServer } from './tools.js';

const MAX_BODY_BYTES = 64 * 1024;

function reject(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify({ error: message }));
}

export function createMcpHttpServer(config: Config) {
  // Stateless: a fresh MCP server per request, bound to that request's token. Nothing is shared between users.
  const handler = createMcpHandler(({ authInfo }) => {
    if (!authInfo) throw new Error('Unauthenticated request reached the MCP handler');
    return buildServer(createApi(config.COMMERCE_API_URL, authInfo.token, config.UPSTREAM_TIMEOUT_MS));
  }, { onerror: (e) => console.error('MCP error:', e.message) });
  const mcp = toNodeHandler(handler);
  const hosts = config.ALLOWED_HOSTS.length ? config.ALLOWED_HOSTS : localhostAllowedHostnames();

  async function route(req: IncomingMessage, res: ServerResponse) {
    const path = new URL(req.url ?? '/', 'http://local').pathname;
    if (path === '/healthz') return res.writeHead(200).end('ok');
    if (path !== '/mcp') return reject(res, 404, 'Not found');

    // DNS-rebinding protection.
    if (!validateHostHeader(req.headers.host, hosts).ok) return reject(res, 403, 'Host not allowed');
    const origin = req.headers.origin;
    if (origin && !config.ALLOWED_ORIGINS.includes(origin)) return reject(res, 403, 'Origin not allowed');
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) return reject(res, 413, 'Request too large');

    const [scheme, token] = (req.headers.authorization ?? '').split(' ');
    const challenge = { 'www-authenticate': 'Bearer realm="twiggy"' };
    if (scheme?.toLowerCase() !== 'bearer' || !token) return reject(res, 401, 'Bearer token required', challenge);

    let who: { userId: string; kind: string };
    try {
      // The Commerce API is the single authority on tokens; this server holds no signing secret.
      who = await createApi(config.COMMERCE_API_URL, token, config.UPSTREAM_TIMEOUT_MS)('GET', '/api/auth/whoami');
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return reject(res, 401, 'Invalid or expired token', { 'www-authenticate': 'Bearer error="invalid_token"' });
      }
      return reject(res, 503, 'Authentication service unavailable');
    }
    if (who.kind !== 'mcp' && who.kind !== 'agent') return reject(res, 403, 'This token type cannot use MCP');

    Object.assign(req, { auth: { token, clientId: who.userId, scopes: [who.kind] } });
    return mcp(req, res);
  }

  const server = createServer((req, res) => {
    void Promise.resolve(route(req, res)).catch((error) => {
      console.error('Request failed:', error);
      if (!res.headersSent) reject(res, 500, 'Something went wrong');
      else res.end();
    });
  });
  server.requestTimeout = 30_000;
  server.on('close', () => void handler.close());
  return server;
}
