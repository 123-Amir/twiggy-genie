import { Genie } from './agent.js';
import { loadConfig } from './config.js';
import { buildGenieApp } from './http.js';
import { McpConnection } from './mcp.js';
import { AnthropicModel, GeminiModel } from './model.js';
import { createPreferenceStore } from './preferences.js';

const config = loadConfig();
const preferences = createPreferenceStore(config.COMMERCE_API_URL);
const model = (() => {
  if (config.LLM_PROVIDER === 'gemini') {
    if (!config.GEMINI_API_KEY) return undefined;
    const modelName = config.GEMINI_MODEL
      ?? (config.GENIE_MODEL?.startsWith('gemini-') ? config.GENIE_MODEL : 'gemini-2.5-flash');
    return new GeminiModel(config.GEMINI_API_KEY, modelName);
  }
  if (!config.ANTHROPIC_API_KEY) return undefined;
  return new AnthropicModel(config.ANTHROPIC_API_KEY, config.GENIE_MODEL ?? 'claude-sonnet-5-5');
})();
if (!model) console.warn(`Genie AI chat is disabled: configure a key for the ${config.LLM_PROVIDER} provider.`);
const genie = new Genie({
  model,
  connect: (token) => new McpConnection(config.MCP_URL, token),
  maxToolCalls: config.MAX_TOOL_CALLS_PER_TURN,
  maxHistory: config.MAX_HISTORY_MESSAGES,
  preferences,
});
const app = buildGenieApp(config, genie);
await app.listen({ port: config.PORT, host: config.HOST });
console.log(`Genie on http://${config.HOST}:${config.PORT}`);
