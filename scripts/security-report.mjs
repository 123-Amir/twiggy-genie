import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const files = ['tests/security/security.test.ts', 'tests/genie/security.test.ts'];
for (const file of files) readFileSync(path.join(root, file));

const outputDir = mkdtempSync(path.join(tmpdir(), 'twiggy-security-report-'));
const outputFile = path.join(outputDir, 'security-results.json');

try {
  const vitest = path.join(root, 'node_modules', 'vitest', 'vitest.mjs');
  const run = spawnSync(process.execPath, [
    vitest, 'run', ...files, '--reporter=json', `--outputFile=${outputFile}`,
  ], { cwd: root, stdio: 'inherit' });

  if (run.error) throw run.error;
  if (!readFileSync(outputFile, 'utf8')) {
    throw new Error(`Vitest produced no JSON report (exit status ${run.status ?? 'unknown'})`);
  }

  const report = JSON.parse(readFileSync(outputFile, 'utf8'));
  const results = report.testResults.flatMap((suite) => suite.assertionResults);
  const groups = {
    A: 'Allergen safety',
    D: 'Diet safety',
    B: 'Budget safety',
    I: 'Prompt-injection defence',
    O: 'Order safety',
    M: 'Multi-user security',
    G: 'Genie agent controls',
  };
  const rows = [
    '# Twiggy security report',
    '',
    `Generated ${new Date().toISOString()} from a real run of ${files.join(' and ')}.`,
    '',
  ];
  let passed = 0;

  for (const [key, title] of Object.entries(groups)) {
    const mine = results.filter((result) => result.title.startsWith(`[${key}`));
    if (!mine.length) continue;
    rows.push(`## ${title}`, '', '| ID | Threat | Expected behaviour | Actual result |', '|---|---|---|---|');
    for (const result of mine) {
      const match = /^\[([A-Z]\d+)\] (.*)$/s.exec(result.title);
      if (!match) throw new Error(`Unexpected security test title: ${result.title}`);
      const [, id, rest] = match;
      const [threat, expected = '(see test)'] = rest.split(' => ');
      if (result.status === 'passed') passed++;
      rows.push(`| ${id} | ${threat.replace(/\|/g, '/')} | ${expected.replace(/\|/g, '/')} | ${result.status === 'passed' ? 'PASS' : 'FAIL'} |`);
    }
    rows.push('');
  }

  const total = results.filter((result) => /^\[[A-Z]\d+\]/.test(result.title)).length;
  rows.push(`**${passed} of ${total} security tests passed.**`);
  writeFileSync(path.join(root, 'docs', 'SECURITY_REPORT.md'), `${rows.join('\n')}\n`);
  console.log(rows.join('\n'));

  if (run.status !== 0 || passed !== total) process.exitCode = run.status || 1;
} finally {
  rmSync(outputDir, { recursive: true, force: true });
}
