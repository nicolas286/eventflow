import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const base = '7fde18d74e74c98869d1d173fa060de89abfa8d2';
const version = '20261228105003';
const migration = `supabase/migrations/${version}_restrict_subscription_and_email_execution.sql`;
const allowed = new Set([
  migration,
  'docs/security/rollback_internal_execution.sql',
  'tests/database/internal_execution.sql',
  'tests/database/internal_execution_regressions.sql',
  '.github/workflows/deploy.yml',
  'scripts/deployment/rpc-release.mjs',
  'tests/deployment/rpc-release.checks.mjs',
]);

// One production backport. Never route a mixed release through either job.
export function releaseMode(before, files, readMigration) {
  if (!files.includes(migration)) return 'full';
  if (before !== base || files.length !== allowed.size || !files.every(file => allowed.has(file))) {
    throw new Error('Review the base and complete file set of the RPC release');
  }
  const digest = createHash('sha256').update(readMigration().replaceAll('\r\n', '\n')).digest('hex');
  if (digest !== '77603cbdaa1b90562e92e2e8d5ab7ec8d7817fbfed383d9ad2d192c29ff1ecd5') {
    throw new Error('Unexpected RPC migration contents');
  }
  return 'rpc';
}

export function historyCheck(files, applied) {
  const versions = files.map(file => {
    const match = /^(\d{14})_.+\.sql$/.exec(file);
    if (!match) throw new Error('Unexpected migration file');
    return match[1];
  }).sort();
  if (versions.length !== 48 || new Set(versions).size !== 48 || versions.at(-1) !== version) {
    throw new Error('Unexpected local migration history');
  }
  if (!applied) versions.pop();
  return `DO $guard$
BEGIN
  IF (SELECT array_agg(version::text ORDER BY version) FROM supabase_migrations.schema_migrations)
     IS DISTINCT FROM ARRAY['${versions.join("','")}']::text[] THEN
    RAISE EXCEPTION 'Unexpected production migration history';
  END IF;
END
$guard$;\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { BEFORE, GITHUB_SHA, GITHUB_OUTPUT, RUNNER_TEMP, GITHUB_REF, GITHUB_EVENT_NAME } = process.env;
  if (GITHUB_EVENT_NAME !== 'push' || GITHUB_REF !== 'refs/heads/main' ||
      ![BEFORE, GITHUB_SHA].every(sha => /^[0-9a-f]{40}$/.test(sha))) {
    throw new Error('Expected a main push with two commit IDs');
  }
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
  git('merge-base', '--is-ancestor', BEFORE, GITHUB_SHA);
  const files = git('diff', '--name-only', '--no-renames', '-z', BEFORE, GITHUB_SHA, '--').split('\0').filter(Boolean);
  const mode = releaseMode(BEFORE, files, () => readFileSync(migration, 'utf8'));
  if (mode === 'rpc') {
    const migrations = readdirSync('supabase/migrations');
    writeFileSync(join(RUNNER_TEMP, 'rpc-before.sql'), historyCheck(migrations, false));
    writeFileSync(join(RUNNER_TEMP, 'rpc-after.sql'), historyCheck(migrations, true));
  }
  appendFileSync(GITHUB_OUTPUT, `mode=${mode}\n`);
}
