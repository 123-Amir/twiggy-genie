/**
 * npm run eval [-- --agent reference|anthropic|gemini] [--skip-careless] [--verify-repro] [--out DIR]
 * Runs the 40 dataset intents (and extras) against the real stack and writes machine-readable results.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { aggregate, codeFingerprint, summaryMarkdown, toCsv } from './report.js';
import { makeModel, type ModelKind } from './runner.js';
import { loadDataset } from './oracle.js';
import { runAll } from './suite.js';
import { DEFAULT_CLOCK, startEvalStack } from './stack.js';
import pkg from '../package.json' with { type: 'json' };

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1] ?? 'true'; };
const has = (name: string) => process.argv.includes(`--${name}`);

async function main() {
  const requestedAgent = arg('agent') ?? 'reference';
  if (requestedAgent === 'careless') throw new Error('The careless agent always runs as the adversary, not with --agent');
  if (!['reference', 'anthropic', 'gemini'].includes(requestedAgent)) {
    throw new Error('--agent must be reference, anthropic, or gemini');
  }
  const agent = requestedAgent as ModelKind;
  makeModel(agent); // fail fast, before touching the database, if the chosen agent cannot run
  const ds = loadDataset('data');
  if (ds.intents.length < 25) throw new Error('Expected at least 25 intents');
  const stack = await startEvalStack(process.env.EVAL_CLOCK ?? DEFAULT_CLOCK);
  const started = new Date().toISOString();
  try {
    const groups = await runAll(stack, ds, agent, { skipCareless: has('skip-careless') });
    const { label, config } = makeModel(agent);
    const meta = {
      run: { id: `${agent}-${codeFingerprint()}`, started_at: started, eval_clock: stack.clock.now.toISOString(), code_fingerprint: codeFingerprint(), node: process.version, database: stack.databaseName, seeded: stack.seeded, app_version: pkg.version },
      dataset: ds.version,
      model: {
        agent, name: label, config, llm_requested: agent === 'anthropic' || agent === 'gemini',
        pricing: 'eval/pricing.json',
        price_model: process.env.PRICE_MODEL ?? (agent === 'reference' || agent === 'careless' ? 'claude-sonnet-5-5' : label),
      },
      settings: { max_tool_calls_per_turn: 8, max_history_messages: 40, travel_speed_kmh: 20, confirmation_ttl_seconds: 300, tasks_run_sequentially: true },
    };
    const records = groups.flatMap((g) => g.records);
    const out = path.resolve(arg('out') ?? 'eval/results/latest');
    mkdirSync(out, { recursive: true });
    const aggregates = Object.fromEntries(groups.map((g) => [g.name, aggregate(g.records)]));
    const digest = records.map((r) => `${r.task_id}:${r.digest}`).join('\n');
    writeFileSync(path.join(out, 'results.json'), JSON.stringify({ meta, aggregates, results_digest: digest, tasks: records }, null, 2));
    writeFileSync(path.join(out, 'tasks.csv'), toCsv(records));
    writeFileSync(path.join(out, 'summary.md'), summaryMarkdown(meta, groups));
    console.log(summaryMarkdown(meta, groups));
    console.log(`Wrote ${out}/{results.json,tasks.csv,summary.md}`);

    if (has('verify-repro')) {
      console.log('Re-running everything from a clean database to check reproducibility...');
      await stack.close();
      const again = await startEvalStack(process.env.EVAL_CLOCK ?? DEFAULT_CLOCK);
      try {
        const second = (await runAll(again, ds, agent, { skipCareless: has('skip-careless') })).flatMap((g) => g.records);
        const diffs = records.flatMap((r, i) => (r.digest === second[i]?.digest ? [] : [r.task_id]));
        const verdict = { identical: diffs.length === 0, tasks: records.length, differing_tasks: diffs };
        writeFileSync(path.join(out, 'reproducibility.json'), JSON.stringify(verdict, null, 2));
        console.log(`Reproducibility: ${verdict.identical ? 'IDENTICAL' : 'DIFFERENT'} outcomes across two full runs (${records.length} tasks)`, diffs.length ? diffs : '');
        process.exitCode = verdict.identical ? 0 : 1;
      } finally { await again.close(); }
      return;
    }
  } finally {
    await stack.close().catch(() => undefined);
  }
}
main().catch((e) => { console.error(e instanceof Error && /ANTHROPIC_API_KEY/.test(e.message) ? `Error: ${e.message}` : e); process.exit(1); });
