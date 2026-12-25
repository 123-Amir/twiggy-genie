import type { Model, ModelEvent, ModelRequest } from '../genie/src/model.js';
import { McpConnection, type ToolOutcome } from '../genie/src/mcp.js';

export interface CallRecord { tool: string; ms: number; isError: boolean; code?: string }

/** The same MCP connection Genie uses, plus a record of every call it makes. */
export class CountingConnection extends McpConnection {
  records: CallRecord[] = [];
  async call(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    const t0 = performance.now();
    try {
      const out = await super.call(name, args);
      this.records.push({ tool: name, ms: performance.now() - t0, isError: out.isError, code: out.isError ? String(out.data?.code) : undefined });
      return out;
    } catch (error) {
      this.records.push({ tool: name, ms: performance.now() - t0, isError: true, code: 'TRANSPORT' });
      throw error;
    }
  }
}

export interface Usage { calls: number; input_tokens: number; output_tokens: number; estimated: boolean; available: boolean }

/**
 * Counts model calls and tokens. If the provider reports usage it is used as is. Otherwise tokens are
 * ESTIMATED from the size of what would be sent and received (about 4 characters per token).
 */
export class MeteredModel implements Model {
  usage: Usage = { calls: 0, input_tokens: 0, output_tokens: 0, estimated: false, available: false };
  constructor(private inner: Model) {}
  async *stream(req: ModelRequest): AsyncGenerator<ModelEvent> {
    this.usage.calls++;
    let reported = false;
    let outChars = 0;
    for await (const ev of this.inner.stream(req)) {
      if (ev.type === 'usage') { reported = true; this.usage.input_tokens += ev.input_tokens; this.usage.output_tokens += ev.output_tokens; }
      if (ev.type === 'final') outChars = JSON.stringify(ev.content).length;
      yield ev;
    }
    if (!reported) {
      this.usage.estimated = true;
      this.usage.input_tokens += Math.ceil(JSON.stringify({ s: req.system, m: req.messages, t: req.tools }).length / 4);
      this.usage.output_tokens += Math.ceil(outChars / 4);
    }
    this.usage.available = true;
  }
}
