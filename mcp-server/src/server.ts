import { createMcpHttpServer } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const server = createMcpHttpServer(config);
server.listen(config.PORT, config.HOST, () => console.log(`Twiggy MCP on http://${config.HOST}:${config.PORT}/mcp`));
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { server.close(() => process.exit(0)); server.closeAllConnections(); });
}
