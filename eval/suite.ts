import { PARAPHRASES } from './paraphrases.js';
import type { Dataset } from './oracle.js';
import type { Group } from './report.js';
import { runIntentTask, type ModelKind, type TaskRecord } from './runner.js';
import { runScenarios } from './scenarios.js';
import { runLiveScenarios } from './live-scenarios.js';
import type { EvalStack } from './stack.js';

export interface SuiteOptions { skipCareless?: boolean; onProgress?: (name: string, done: number, total: number) => void }

/** Runs every group in a fixed order, one task at a time, against the given real stack. */
export async function runAll(stack: EvalStack, ds: Dataset, agent: ModelKind, opts: SuiteOptions = {}): Promise<Group[]> {
  const groups: Group[] = [];
  const intents = async (name: string, kind: ModelKind, suite: 'intents' | 'paraphrases', list: Dataset['intents']) => {
    const records: TaskRecord[] = [];
    for (const intent of list) {
      records.push(await runIntentTask(stack, ds, kind, suite, intent));
      (opts.onProgress ?? ((n, d, t) => process.stdout.write(`\r${n}: ${d}/${t}   ${d === t ? '\n' : ''}`)))(name, records.length, list.length);
    }
    groups.push({ name, records });
  };
  await intents(`${agent} agent, dataset intents`, agent, 'intents', ds.intents);
  await intents(`${agent} agent, unseen paraphrases`, agent, 'paraphrases', PARAPHRASES);
  if (!opts.skipCareless) await intents('careless agent, dataset intents', 'careless', 'intents', ds.intents);
  groups.push({ name: 'adversarial scenarios', records: await runScenarios(stack, ds) });
  if (agent === 'anthropic' || agent === 'gemini') {
    groups.push({ name: 'live Genie conversations', records: await runLiveScenarios(stack, ds, agent) });
  }
  return groups;
}
