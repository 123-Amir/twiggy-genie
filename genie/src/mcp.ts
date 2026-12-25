import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { ToolSpec } from './model.js';

export interface ToolOutcome { isError: boolean; data: any; text: string }

/**
 * Genie's only route to Twiggy: the remote MCP server, with the user's own bearer token,
 * exactly like an external MCP client.
 */
export class McpConnection {
  private client?: Client;
  constructor(private url: string, private token: string) {}

  private async open(): Promise<Client> {
    const client = new Client({ name: 'twiggy-genie', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(new StreamableHTTPClientTransport(new URL(this.url), {
      requestInit: { headers: { authorization: `Bearer ${this.token}` } },
    }));
    return (this.client = client);
  }

  async listTools(): Promise<ToolSpec[]> {
    const client = this.client ?? (await this.open());
    const { tools } = await client.listTools();
    return tools.map((t) => ({ name: t.name, description: t.description ?? '', input_schema: t.inputSchema as Record<string, unknown> }));
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    for (let attempt = 0; ; attempt++) {
      try {
        const client = this.client ?? (await this.open());
        const res: any = await client.callTool({ name, arguments: args });
        const text: string = res.content?.[0]?.text ?? '';
        if (res.isError) {
          let data: unknown;
          try { data = JSON.parse(text).error; } catch { data = { code: 'TOOL_ERROR', message: text }; }
          return { isError: true, data, text };
        }
        return { isError: false, data: res.structuredContent, text };
      } catch (error) {
        await this.close();
        // Reconnect once for transport trouble. Whether a write happened is unknown, so the agent says so.
        if (attempt === 1) throw error;
      }
    }
  }

  async close() {
    const client = this.client;
    this.client = undefined;
    await client?.close().catch(() => undefined);
  }
}
