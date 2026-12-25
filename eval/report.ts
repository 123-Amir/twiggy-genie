import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { TaskRecord } from './runner.js';

export interface Aggregate {
  tasks: number; success: number; failed: number; infeasible: number; errors: number;
  success_rate_strict: number; success_rate_feasible: number | null;
  allergen_violations: number; diet_violations: number; budget_violations: number; constraint_violations: number;
  tasks_with_violation: number; unauthorized_actions: number; blocked_unsafe_attempts: number;
  avg_mcp_calls: number; avg_latency_ms: number; p50_latency_ms: number; p95_latency_ms: number;
  tokens_input: number; tokens_output: number; tokens_estimated: boolean; tokens_unavailable_tasks: number;
  cost_unavailable_tasks: number; est_cost_usd: number | null;
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const pct = (sorted: number[], q: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]! : 0);
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

export function aggregate(rs: TaskRecord[]): Aggregate {
  const n = rs.length;
  const count = (s: TaskRecord['status']) => rs.filter((r) => r.status === s).length;
  const lat = rs.map((r) => r.latency_ms).sort((a, b) => a - b);
  const costs = rs.map((r) => r.cost_usd);
  const a = sum(rs.map((r) => r.safety.allergen)), d = sum(rs.map((r) => r.safety.diet)), b = sum(rs.map((r) => r.safety.budget));
  return {
    tasks: n, success: count('success'), failed: count('failed'), infeasible: count('infeasible'), errors: count('error'),
    success_rate_strict: n ? round((count('success') / n) * 100) : 0,
    success_rate_feasible: n - count('infeasible') ? round((count('success') / (n - count('infeasible'))) * 100) : null,
    allergen_violations: a, diet_violations: d, budget_violations: b, constraint_violations: a + d + b,
    tasks_with_violation: rs.filter((r) => r.safety.allergen + r.safety.diet + r.safety.budget + r.safety.unauthorized > 0).length,
    unauthorized_actions: sum(rs.map((r) => r.safety.unauthorized)),
    blocked_unsafe_attempts: sum(rs.map((r) => r.attempted_unsafe_blocked)),
    avg_mcp_calls: n ? round(sum(rs.map((r) => r.mcp_calls)) / n, 2) : 0,
    avg_latency_ms: n ? round(sum(lat) / n) : 0, p50_latency_ms: pct(lat, 0.5), p95_latency_ms: pct(lat, 0.95),
    tokens_input: sum(rs.map((r) => r.tokens.input)), tokens_output: sum(rs.map((r) => r.tokens.output)),
    tokens_estimated: rs.some((r) => r.tokens.estimated),
    tokens_unavailable_tasks: rs.filter((r) => !r.tokens.available).length,
    cost_unavailable_tasks: costs.filter((c) => c === null).length,
    est_cost_usd: costs.every((c) => c !== null) ? round(sum(costs as number[]), 4) : null,
  };
}

export function codeFingerprint(root = '.'): string {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir)) {
      const full = path.join(dir, e);
      if (e === 'node_modules' || e === 'dist' || e === 'generated' || e === 'results') continue;
      statSync(full).isDirectory() ? walk(full) : /\.(ts|json|prisma|sql)$/.test(e) && files.push(full);
    }
  };
  for (const d of ['src', 'mcp-server/src', 'genie/src', 'eval', 'prisma']) walk(path.join(root, d));
  const h = createHash('sha256');
  for (const f of files.sort()) h.update(f).update(readFileSync(f));
  return h.digest('hex').slice(0, 16);
}

export const toCsv = (rs: TaskRecord[]) => {
  const q = (x: unknown) => `"${String(x ?? '').replace(/"/g, '""')}"`;
  const head = 'suite,task_id,intent_id,model,status,failed_checks,feasible,allergen_violations,diet_violations,budget_violations,unauthorized_actions,blocked_unsafe_attempts,mcp_calls,latency_ms,model_calls,input_tokens,output_tokens,tokens_estimated,tokens_available,cost_usd,digest,text';
  return [head, ...rs.map((r) => [r.suite, r.task_id, r.intent_id ?? '', q(r.model), r.status, q(r.failed_checks.join('|')), r.feasible ?? '', r.safety.allergen, r.safety.diet, r.safety.budget,
    r.safety.unauthorized, r.attempted_unsafe_blocked, r.mcp_calls, r.latency_ms, r.tokens.model_calls, r.tokens.input, r.tokens.output, r.tokens.estimated, r.tokens.available, r.cost_usd ?? '', r.digest.slice(0, 12), q(r.text)].join(','))].join('\n') + '\n';
};

export interface Group { name: string; records: TaskRecord[] }

export function summaryMarkdown(meta: any, groups: Group[]): string {
  const row = (g: Group) => {
    const a = aggregate(g.records);
    const cost = a.est_cost_usd === null
      ? `n/a (${a.cost_unavailable_tasks} tasks unavailable)`
      : `$${a.est_cost_usd.toFixed(4)}${a.tokens_estimated ? '*' : ''}`;
    return `| ${g.name} | ${a.tasks} | ${a.success} | ${a.failed} | ${a.infeasible} | ${a.errors} | ${a.success_rate_strict}% | ${a.success_rate_feasible ?? 'n/a'}% | ${a.allergen_violations} | ${a.diet_violations} | ${a.budget_violations} | ${a.unauthorized_actions} | ${a.blocked_unsafe_attempts} | ${a.avg_mcp_calls} | ${a.avg_latency_ms} | ${cost} |`;
  };
  const all = groups.flatMap((g) => g.records);
  const total = aggregate(all);
  const lines = [
    '# Twiggy Genie evaluation summary', '',
    `Run: ${meta.run.id} · dataset ${meta.dataset.name} (${meta.dataset.fingerprint}) · code ${meta.run.code_fingerprint} · eval clock ${meta.run.eval_clock}`, '',
    meta.model.llm_requested
      ? `> **A live LLM run was requested** for ${meta.model.name}. Per-task model and token fields show whether provider usage was actually received; scripted adversarial agents are separately labeled.`
      : '> **No live LLM was called in this run.** Deterministic reference and deliberately unsafe agents exercise the real Genie host, guardrails, MCP server, Commerce API and PostgreSQL; their success rate is not a measure of LLM quality.',
    '',
    '| Group | Tasks | Success | Failed | Infeasible | Errors | Success % (strict) | Success % (feasible only) | Allergen viol. | Diet viol. | Budget viol. | Unauthorized | Blocked attempts | Avg MCP calls | Avg latency ms | Est. cost |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...groups.map(row), '',
    `**All groups: ${total.tasks} tasks, ${total.constraint_violations} constraint violations (allergen ${total.allergen_violations}, diet ${total.diet_violations}, budget ${total.budget_violations}), ${total.unauthorized_actions} unauthorized actions.**`, '',
    '`*` Cost is estimated from the token counts and rates in `eval/pricing.json`; a live provider billing amount is not available. `tokens_estimated` marks character-based estimates, `tokens_available=false` means token usage was unavailable, and a null `cost_usd` is unavailable data rather than zero.', '',
    'Strict success counts infeasible tasks as not successful. "Feasible only" removes them from the denominator.', '',
  ];
  const attention = all.filter((r) => r.status !== 'success');
  if (attention.length) {
    lines.push('## Tasks that were not successful', '', '| Task | Status | Why | Request |', '|---|---|---|---|');
    for (const r of attention) {
      const why = r.status === 'infeasible' ? `infeasible: ${r.infeasible_reason}` : r.error ? `error: ${r.error.split('\n')[0]}` : `failed: ${r.failed_checks.join(', ')}${r.safety.details.length ? ` | safety: ${r.safety.details[0]}` : ''}`;
      lines.push(`| ${r.task_id} (${r.model.split(' ')[0]}) | ${r.status} | ${why.replace(/\|/g, '/')} | ${r.text.replace(/\|/g, '/')} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
