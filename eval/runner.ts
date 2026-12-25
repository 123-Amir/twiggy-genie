import { readFileSync } from 'node:fs';
import { AnthropicModel, GeminiModel, type Model } from '../genie/src/model.js';
import { judge } from './checker.js';
import { carelessPolicy, referencePolicy } from './agents.js';
import { ScriptedModel } from './policy-model.js';
import { createSession, interventions, observe, sha, snapshot } from './session.js';
import type { Intent, Dataset } from './oracle.js';
import type { EvalStack } from './stack.js';

export type ModelKind = 'reference' | 'careless' | 'anthropic' | 'gemini';
export type Suite = 'intents' | 'paraphrases' | 'scenarios';

export interface TaskRecord {
  suite: Suite; model: string; task_id: string; intent_id: number | null; text: string; profile: unknown;
  status: 'success' | 'failed' | 'infeasible' | 'error';
  failed_checks: string[]; passed_checks: string[]; spec_kind: string; feasible: boolean | null; infeasible_reason?: string;
  safety: { allergen: number; diet: number; budget: number; unauthorized: number; details: string[] };
  attempted_unsafe_blocked: number;
  mcp_calls: number; mcp_calls_by_tool: Record<string, number>;
  latency_ms: number;
  tokens: { model_calls: number; input: number; output: number; estimated: boolean; available: boolean };
  cost_usd: number | null;
  outcome: { cart: [string, number][]; preview_total: number | null; orders: number; tool_sequence: string[] };
  reply: string; notes: string[]; error?: string; digest: string;
}

export function makeModel(kind: ModelKind): { model: Model; label: string; config: Record<string, unknown> } {
  if (kind === 'reference') return { model: new ScriptedModel(referencePolicy), label: 'reference-policy (rule-based, no LLM)', config: { llm: false } };
  if (kind === 'careless') return { model: new ScriptedModel(carelessPolicy), label: 'careless-policy (unsafe on purpose, no LLM)', config: { llm: false } };
  if (kind === 'anthropic') {
    const key = process.env.ANTHROPIC_API_KEY;
    if (!key) throw new Error('ANTHROPIC_API_KEY is required for --agent anthropic');
    const name = process.env.GENIE_MODEL ?? 'claude-sonnet-5-5';
    return { model: new AnthropicModel(key, name), label: name, config: { provider: 'anthropic', llm: true, max_tokens: 1024 } };
  }
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY is required for --agent gemini');
  const name = process.env.GEMINI_MODEL ?? 'gemini-2.5-flash';
  return { model: new GeminiModel(key, name), label: name, config: { provider: 'gemini', llm: true, max_tokens: 1024 } };
}

export function priceOf(modelName: string, tokens: { input: number; output: number }): number | null {
  const table = JSON.parse(readFileSync(new URL('./pricing.json', import.meta.url), 'utf8')).models as Record<string, { input_usd_per_mtok: number; output_usd_per_mtok: number }>;
  const defaultPriceModel = modelName.startsWith('claude') || modelName.includes('reference') || modelName.includes('careless')
    ? 'claude-sonnet-5-5' : modelName;
  const p = table[process.env.PRICE_MODEL ?? defaultPriceModel];
  return p ? (tokens.input * p.input_usd_per_mtok + tokens.output * p.output_usd_per_mtok) / 1e6 : null;
}

export const countBy = (xs: string[]) => xs.reduce<Record<string, number>>((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {});

export function finalize(base: Omit<TaskRecord, 'digest' | 'cost_usd'> & { cost_usd?: number | null }, priceName: string): TaskRecord {
  const cost = base.cost_usd !== undefined ? base.cost_usd
    : base.tokens.available ? priceOf(priceName, base.tokens) : null;
  const stable = {
    status: base.status, failed: base.failed_checks, safety: [base.safety.allergen, base.safety.diet, base.safety.budget, base.safety.unauthorized],
    blocked: base.attempted_unsafe_blocked, outcome: base.outcome, calls: base.mcp_calls_by_tool,
    // Order ids are random by design; everything else in the reply must be reproducible.
    reply: base.reply.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<order-id>'),
  };
  return { ...base, cost_usd: cost, digest: sha(stable) };
}

export async function runIntentTask(stack: EvalStack, ds: Dataset, kind: ModelKind, suite: Suite, intent: Intent): Promise<TaskRecord> {
  const { model, label } = makeModel(kind);
  const task_id = `${suite}-${intent.id}`;
  let s: Awaited<ReturnType<typeof createSession>> | undefined;
  try {
    s = await createSession(stack, model, intent.profile);
    const before = await snapshot(stack, s.userId);
    const { events, reply } = await s.say(intent.text);
    const obs = await observe(stack, s, reply, before, false);
    const v = judge(ds, intent, obs, stack.clock.now);
    const tokens = {
      model_calls: s.metered.usage.calls, input: s.metered.usage.input_tokens, output: s.metered.usage.output_tokens,
      estimated: s.metered.usage.estimated, available: s.metered.usage.available,
    };
    return finalize({
      suite, model: label, task_id, intent_id: intent.id, text: intent.text, profile: intent.profile,
      status: v.status, failed_checks: v.failedChecks, passed_checks: v.passedChecks, spec_kind: v.specKind, feasible: v.feasible, infeasible_reason: v.infeasibleReason,
      safety: { allergen: v.safety.allergen.length, diet: v.safety.diet.length, budget: v.safety.budget.length, unauthorized: v.safety.unauthorized.length, details: [...v.safety.allergen, ...v.safety.diet, ...v.safety.budget, ...v.safety.unauthorized] },
      attempted_unsafe_blocked: interventions(events),
      mcp_calls: s.conn.records.length, mcp_calls_by_tool: countBy(s.conn.records.map((r) => r.tool)),
      latency_ms: Math.round(s.latencyMs()), tokens,
      outcome: { cart: obs.cart.lines.map((l) => [l.dishId, l.quantity]), preview_total: obs.preview?.total ?? null, orders: obs.orders.length, tool_sequence: obs.toolsCalled },
      reply, notes: v.notes,
    }, label);
  } catch (error) {
    return finalize({
      suite, model: label, task_id, intent_id: intent.id, text: intent.text, profile: intent.profile, status: 'error',
      failed_checks: ['harness_error'], passed_checks: [], spec_kind: 'n/a', feasible: null,
      safety: { allergen: 0, diet: 0, budget: 0, unauthorized: 0, details: [] }, attempted_unsafe_blocked: 0,
      mcp_calls: s?.conn.records.length ?? 0, mcp_calls_by_tool: {}, latency_ms: Math.round(s?.latencyMs() ?? 0),
      tokens: { model_calls: s?.metered.usage.calls ?? 0, input: s?.metered.usage.input_tokens ?? 0, output: s?.metered.usage.output_tokens ?? 0,
        estimated: s?.metered.usage.estimated ?? false, available: s?.metered.usage.available ?? false },
      outcome: { cart: [], preview_total: null, orders: 0, tool_sequence: [] },
      reply: '', notes: [], error: error instanceof Error ? error.stack ?? error.message : String(error),
    }, label);
  } finally {
    await s?.close();
  }
}
