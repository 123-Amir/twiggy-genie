import Anthropic from '@anthropic-ai/sdk';
import { randomUUID } from 'node:crypto';

export type TextBlock = { type: 'text'; text: string };
export type ToolUseBlock = { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };
export type ToolResultBlock = { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };
export type Block = TextBlock | ToolUseBlock | ToolResultBlock;
export interface Message { role: 'user' | 'assistant'; content: string | Block[] }
export interface ToolSpec { name: string; description: string; input_schema: Record<string, unknown> }

export interface ModelRequest { system: string; messages: Message[]; tools: ToolSpec[]; signal?: AbortSignal }
export type ModelEvent =
  | { type: 'text'; delta: string }
  | { type: 'usage'; input_tokens: number; output_tokens: number }
  | { type: 'final'; content: (TextBlock | ToolUseBlock)[] };

/** The only thing the agent needs from an LLM. Tests supply a scripted implementation. */
export interface Model { stream(req: ModelRequest): AsyncGenerator<ModelEvent> }

export class AnthropicModel implements Model {
  private client: Anthropic;
  constructor(apiKey: string, private model: string, private maxTokens = 1024) {
    this.client = new Anthropic({ apiKey });
  }

  async *stream(req: ModelRequest): AsyncGenerator<ModelEvent> {
    const stream = this.client.messages.stream({
      model: this.model,
      max_tokens: this.maxTokens,
      system: req.system,
      messages: req.messages as Anthropic.MessageParam[],
      tools: req.tools as Anthropic.Tool[],
    }, { signal: req.signal });
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        yield { type: 'text', delta: event.delta.text };
      }
    }

    const message = await stream.finalMessage();
    const content = message.content.flatMap((block): (TextBlock | ToolUseBlock)[] =>
      block.type === 'text' ? [{ type: 'text', text: block.text }]
      : block.type === 'tool_use' ? [{ type: 'tool_use', id: block.id, name: block.name, input: block.input as Record<string, unknown> }]
      : []);
    yield { type: 'usage', input_tokens: message.usage.input_tokens, output_tokens: message.usage.output_tokens };
    yield { type: 'final', content };
  }
}

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function geminiSchema(schema: unknown): JsonRecord {
  if (!isRecord(schema)) return {};
  const out: JsonRecord = {};
  const types: Record<string, string> = {
    object: 'OBJECT', array: 'ARRAY', string: 'STRING', number: 'NUMBER',
    integer: 'INTEGER', boolean: 'BOOLEAN',
  };
  if (typeof schema.type === 'string') out.type = types[schema.type] ?? schema.type;
  for (const key of ['description', 'format', 'nullable', 'enum', 'required', 'minimum', 'maximum',
    'minItems', 'maxItems', 'minLength', 'maxLength', 'pattern', 'propertyOrdering']) {
    if (schema[key] !== undefined) out[key] = schema[key];
  }
  if (isRecord(schema.properties)) {
    out.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([key, value]) => [key, geminiSchema(value)]),
    );
  }
  if (schema.items !== undefined) out.items = geminiSchema(schema.items);
  return out;
}

function geminiContents(messages: Message[]) {
  const toolNames = new Map<string, string>();
  return messages.map((message) => {
    const parts: JsonRecord[] = [];
    if (typeof message.content === 'string') {
      parts.push({ text: message.content });
    } else {
      for (const block of message.content) {
        if (block.type === 'text') {
          parts.push({ text: block.text });
        } else if (block.type === 'tool_use') {
          toolNames.set(block.id, block.name);
          parts.push({ functionCall: { name: block.name, args: block.input } });
        } else {
          const name = toolNames.get(block.tool_use_id);
          if (!name) throw new Error('Gemini tool result has no matching function call');
          let result: unknown = block.content;
          try { result = JSON.parse(block.content) as unknown; } catch { /* Tool output may be plain text. */ }
          const response: JsonRecord = isRecord(result) ? { ...result } : { result };
          if (block.is_error) response.is_error = true;
          parts.push({ functionResponse: { name, response } });
        }
      }
    }
    return { role: message.role === 'assistant' ? 'model' : 'user', parts };
  });
}

/** Gemini's REST streaming adapter; keeps the agent's provider-neutral tool and message contract. */
export class GeminiModel implements Model {
  constructor(
    private apiKey: string,
    private model = 'gemini-2.5-flash',
    private maxTokens = 1024,
    private fetcher: typeof fetch = fetch,
  ) {}

  async *stream(req: ModelRequest): AsyncGenerator<ModelEvent> {
    const declarations = req.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: geminiSchema(tool.input_schema),
    }));
    const response = await this.fetcher(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: req.system }] },
          contents: geminiContents(req.messages),
          ...(declarations.length ? { tools: [{ functionDeclarations: declarations }] } : {}),
          generationConfig: { maxOutputTokens: this.maxTokens },
        }),
        signal: req.signal,
      },
    );
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 500);
      throw new Error(`Gemini API request failed (${response.status}): ${detail}`);
    }
    if (!response.body) throw new Error('Gemini API returned no streaming response body');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const content: (TextBlock | ToolUseBlock)[] = [];
    const calls = new Map<string, ToolUseBlock>();
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let buffer = '';

    const parseEvent = (event: string): string[] => {
      const data = event.split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n');
      if (!data || data === '[DONE]') return [];
      const payload: unknown = JSON.parse(data);
      if (!isRecord(payload)) return [];
      const deltas: string[] = [];
      const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
      candidates.forEach((candidate, candidateIndex) => {
        if (!isRecord(candidate) || !isRecord(candidate.content) || !Array.isArray(candidate.content.parts)) return;
        candidate.content.parts.forEach((part, partIndex) => {
          if (!isRecord(part)) return;
          if (typeof part.text === 'string') {
            const last = content.at(-1);
            if (last?.type === 'text') last.text += part.text;
            else content.push({ type: 'text', text: part.text });
            deltas.push(part.text);
          }
          if (!isRecord(part.functionCall)) return;
          const name = part.functionCall.name;
          if (typeof name !== 'string') return;
          const key = typeof part.functionCall.id === 'string'
            ? part.functionCall.id : `${candidateIndex}:${partIndex}:${name}`;
          let block = calls.get(key);
          if (!block) {
            block = { type: 'tool_use', id: `gemini_${randomUUID()}`, name, input: {} };
            calls.set(key, block);
            content.push(block);
          }
          if (isRecord(part.functionCall.args)) block.input = { ...block.input, ...part.functionCall.args };
        });
      });
      if (isRecord(payload.usageMetadata)) {
        if (typeof payload.usageMetadata.promptTokenCount === 'number') inputTokens = payload.usageMetadata.promptTokenCount;
        if (typeof payload.usageMetadata.candidatesTokenCount === 'number') outputTokens = payload.usageMetadata.candidatesTokenCount;
      }
      return deltas;
    };

    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() ?? '';
      for (const event of events) {
        for (const delta of parseEvent(event)) yield { type: 'text', delta };
      }
      if (done) {
        if (buffer.trim()) {
          for (const delta of parseEvent(buffer)) yield { type: 'text', delta };
        }
        break;
      }
    }
    await reader.cancel().catch(() => undefined);
    if (inputTokens !== undefined && outputTokens !== undefined) {
      yield { type: 'usage', input_tokens: inputTokens, output_tokens: outputTokens };
    }
    yield { type: 'final', content };
  }
}
