import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../genie/src/config.js';
import { GeminiModel, type ModelEvent, type ModelRequest } from '../../genie/src/model.js';

const sse = (payload: unknown) =>
  `data: ${JSON.stringify(payload)}\r\n\r\n`;

describe('Gemini model adapter', () => {
  it('keeps both providers selectable with or without a configured key', () => {
    const common = { COMMERCE_API_URL: 'http://127.0.0.1:3000', MCP_URL: 'http://127.0.0.1:3001/mcp' };
    expect(loadConfig({ ...common, LLM_PROVIDER: 'gemini', GEMINI_API_KEY: 'gemini-key' }).LLM_PROVIDER).toBe('gemini');
    expect(loadConfig({ ...common, LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'anthropic-key' }).LLM_PROVIDER).toBe('anthropic');
    expect(loadConfig({ ...common, LLM_PROVIDER: 'gemini', GEMINI_API_KEY: '' }).GEMINI_API_KEY).toBeUndefined();
    expect(loadConfig({ ...common, LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: '' }).ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('streams text and usage, maps tool schemas, and pairs function responses', async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const responses = [
      new Response([
        sse({ candidates: [{ content: { parts: [{ text: 'I found ' }] } }] }),
        sse({
          candidates: [{ content: { parts: [
            { text: 'dosa.' },
            { functionCall: { name: 'search_restaurants', args: { dish: 'dosa' } } },
          ] } }],
          usageMetadata: { promptTokenCount: 23, candidatesTokenCount: 5 },
        }),
      ].join(''), { headers: { 'content-type': 'text/event-stream' } }),
      new Response(sse({ candidates: [{ content: { parts: [{ text: 'Here are options.' }] } }] }), {
        headers: { 'content-type': 'text/event-stream' },
      }),
    ];
    const fetcher: typeof fetch = async (input, init) => {
      requests.push({ url: String(input), init: init ?? {} });
      return responses.shift()!;
    };
    const model = new GeminiModel('test-gemini-key', 'gemini-2.5-flash', 1024, fetcher);
    const request: ModelRequest = {
      system: 'Be safe.',
      messages: [{ role: 'user', content: 'Find dosa.' }],
      tools: [{
        name: 'search_restaurants', description: 'Search menu data.',
        input_schema: {
          type: 'object', additionalProperties: false, required: ['dish'],
          properties: { dish: { type: 'string' } },
        },
      }],
    };

    const firstEvents: ModelEvent[] = [];
    for await (const event of model.stream(request)) firstEvents.push(event);
    const finalEvent = firstEvents.find((event) => event.type === 'final');
    const toolCall = finalEvent?.content.find((block) => block.type === 'tool_use');

    expect(firstEvents.filter((event) => event.type === 'text').map((event) => event.delta).join('')).toBe('I found dosa.');
    expect(firstEvents).toContainEqual({ type: 'usage', input_tokens: 23, output_tokens: 5 });
    expect(toolCall).toMatchObject({ type: 'tool_use', name: 'search_restaurants', input: { dish: 'dosa' } });
    if (!finalEvent || !toolCall || toolCall.type !== 'tool_use') throw new Error('Expected a Gemini function call');

    const firstBody = JSON.parse(String(requests[0]!.init.body));
    expect(requests[0]!.url).toContain('/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
    expect(new Headers(requests[0]!.init.headers).get('x-goog-api-key')).toBe('test-gemini-key');
    expect(firstBody.tools[0].functionDeclarations[0].parameters).toEqual({
      type: 'OBJECT', required: ['dish'], properties: { dish: { type: 'STRING' } },
    });
    expect(JSON.stringify(firstBody)).not.toContain('test-gemini-key');

    const followup: ModelRequest = {
      ...request,
      messages: [
        ...request.messages,
        { role: 'assistant', content: finalEvent.content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolCall.id, content: '{"restaurants":[]}' }] },
      ],
    };
    for await (const _event of model.stream(followup)) {}
    const secondBody = JSON.parse(String(requests[1]!.init.body));
    expect(secondBody.contents.at(-1).parts[0].functionResponse).toMatchObject({
      name: 'search_restaurants', response: { restaurants: [] },
    });
  });
});
