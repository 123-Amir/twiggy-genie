import { Genie, type GenieEvent } from '../../genie/src/agent.js';
import { McpConnection } from '../../genie/src/mcp.js';
import { newState, type ConversationState } from '../../genie/src/state.js';
import { createPreferenceStore } from '../../genie/src/preferences.js';
import { subject, type Stack } from '../helpers/harness.js';

export { ScriptedModel, type Ctx, type Policy, type Step, type ToolCallRecord } from '../../eval/policy-model.js';
import { ScriptedModel, type Ctx, type Policy } from '../../eval/policy-model.js';

export interface Turn { user: string; events: GenieEvent[]; reply: string }

export function makeGenie(stack: Stack, policy: Policy, mcpUrl = stack.mcpUrl) {
  const model = new ScriptedModel(policy);
  const genie = new Genie({
    model, connect: (token) => new McpConnection(mcpUrl, token), maxToolCalls: 8, maxHistory: 40,
    preferences: createPreferenceStore(stack.apiUrl),
  });
  const connections: McpConnection[] = [];

  async function start(profile: object = {}) {
    const token = await stack.evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru', ...profile });
    const state = newState(subject(token), token);
    return { state, token };
  }
  async function say(state: ConversationState, user: string): Promise<Turn> {
    const events: GenieEvent[] = [];
    for await (const e of genie.turn(state, user)) events.push(e);
    if (state.conn) connections.push(state.conn);
    const reply = events.flatMap((e) => (e.type === 'text' ? [e.delta] : [])).join('');
    return { user, events, reply };
  }
  const close = () => Promise.all(connections.map((c) => c.close()));
  return { genie, model, start, say, close };
}

export const traceLines = (t: Turn) => t.events.flatMap((e) =>
  e.type === 'trace' && e.status !== 'running' ? [`${{ ok: '✓', error: '✗', waiting: '⏸' }[e.status]} ${e.label}${e.detail ? ` (${e.detail})` : ''}`] : []);

export const calls = (t: Turn, name?: string) => t.events.filter((e) => e.type === 'trace' && e.status !== 'running' && (!name || e.tool === name));
export const lastResult = (c: Ctx, name: string) => c.turn.findLast((t) => t.name === name && !t.isError)?.result;
