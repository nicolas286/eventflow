import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { releaseMode, historyCheck } from '../../scripts/deployment/rpc-release.mjs';

const base = '7fde18d74e74c98869d1d173fa060de89abfa8d2';
const migration = 'supabase/migrations/20261228105003_restrict_subscription_and_email_execution.sql';
const paths = [
  '.github/workflows/deploy.yml', 'scripts/deployment/rpc-release.mjs',
  'tests/deployment/rpc-release.checks.mjs', migration,
  'docs/security/rollback_internal_execution.sql',
  'tests/database/internal_execution.sql', 'tests/database/internal_execution_regressions.sql',
];
const content = () => readFileSync(migration, 'utf8');

test('only the reviewed RPC release can select SQL-only delivery', () => {
  assert.equal(releaseMode(base, paths, content), 'rpc');
  assert.equal(releaseMode(base, paths, () => content().replace(/\r?\n/g, '\r\n')), 'rpc');
  assert.equal(releaseMode(base, ['src/app.tsx'], content), 'full');
  assert.equal(releaseMode(base, ['supabase/migrations/other.sql'], content), 'full');
  assert.throws(() => releaseMode(base, paths, () => content() + 'SELECT 1;'), /contents/);
  assert.throws(() => releaseMode('different', paths, content), /base/);
  assert.throws(() => releaseMode(base, [migration], content), /file set/);
  for (const extra of ['src/app.tsx', 'supabase/functions/orders/index.ts', 'supabase/migrations/other.sql']) {
    assert.throws(() => releaseMode(base, [...paths, extra], content), /file set/);
  }
});

test('the production history must exactly match all prior versions before the RPC migration', () => {
  const versions = readdirSync('supabase/migrations').filter(f => f <= migration.split('/').at(-1));
  assert.doesNotMatch(historyCheck(versions, false), /20261228105003/);
  assert.match(historyCheck(versions, true), /20261228105003/);
  assert.throws(() => historyCheck(versions.slice(1), false), /history/);
  assert.throws(() => historyCheck([...versions, '20270101000000_other.sql'], false), /history/);
});
