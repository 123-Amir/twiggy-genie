import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const target = process.argv[2];
const config = target === 'test'
  ? { variable: 'TEST_DATABASE_URL', suffix: '_test' }
  : target === 'eval'
    ? { variable: 'EVAL_DATABASE_URL', suffix: '_eval' }
    : undefined;

if (!config) throw new Error('Usage: node scripts/prepare-db.mjs <test|eval>');

const url = process.env[config.variable];
if (!url) throw new Error(`${config.variable} must be set to a dedicated disposable database URL`);

let database;
try {
  const parsed = new URL(url);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error();
  database = decodeURIComponent(parsed.pathname.slice(1));
} catch {
  throw new Error(`${config.variable} must be a valid PostgreSQL URL`);
}

if (!database.endsWith(config.suffix)) {
  throw new Error(`${config.variable} database name must end in ${config.suffix}`);
}

const prismaCli = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url));
const result = spawnSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
  env: { ...process.env, DATABASE_URL: url },
  stdio: 'inherit',
});

if (result.error) throw result.error;
if (result.status !== 0) process.exitCode = result.status ?? 1;
