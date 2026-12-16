import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAction } from '../src/index.mjs';
import { raceReport } from '../src/reports.mjs';
import { inferCounterRace } from '../src/infer-race.mjs';

const slug = 'fixture/viberaven-action';
const record = 'https://viberaven.dev/p/pr_ABCDEFGHIJKL';
const prLine = 'Proven by VibeRaven, every order holds: ' + record;
const output = (data, status = 0, stderr = '') => ({ status, stdout: JSON.stringify(data), stderr });
const sarif = { version: '2.1.0', runs: [{ tool: { driver: { name: 'VibeRaven' } }, results: [
  { ruleId: 'located', locations: [{ physicalLocation: { artifactLocation: { uri: 'supabase/migrations/001.sql' } } }] },
  { ruleId: 'repo-wide' },
] }] };
const held = { mode: 'deep', complete: true, exhausted: true, status: 'passed', tested: 3, broken: 0,
  proof: { url: record, claim_url: 'https://viberaven.dev/claim/fake-claim' } };
const raceSpec = JSON.stringify({ requests: [
  { id: 'Alice', statements: ['SELECT public.credit(1)'] }, { statements: ['SELECT public.credit(1)'] },
] });
const broken = { mode: 'deep', complete: true, status: 'broken', tested: 2, broken: 1,
  rule: 'Both credits must be recorded. <details> @someone עברית',
  specSHA256: createHash('sha256').update(raceSpec).digest('hex'), shortestBroken: {
  iso: 'read committed', provedShortest: true, order: [
    { session: 0, kind: 'issue', step: 0, sql: 'ignored private source text' },
    { session: 0, kind: 'issue', step: 1 },
    { session: 1, kind: 'issue', step: 1 },
    { session: 1, kind: 'resume', step: 1, inner: 2 },
  ],
} };

function fixture(t, { fork = false, privateRepo = false, currentPrivate = privateRepo, changed = true, staleBase = false, dirty = false, spec = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vr-action-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'repo');
  mkdirSync(join(workspace, 'supabase/migrations'), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.test');
  if (spec) {
    writeFileSync(join(workspace, 'viberaven.race.json'), raceSpec);
    git('add', '--', 'viberaven.race.json');
  }
  git('commit', '-qm', 'Base', '--allow-empty');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(workspace, changed ? 'supabase/migrations/001.sql' : 'README.md'), 'fixture');
  git('add', '--', changed ? 'supabase/migrations/001.sql' : 'README.md');
  git('commit', '-qm', 'Head');
  const head = git('rev-parse', 'HEAD');
  if (dirty) writeFileSync(join(workspace, 'supabase/migrations/001.sql'), 'changed after checkout');
  const eventPath = join(dir, 'event.json');
  writeFileSync(eventPath, JSON.stringify({ number: 7, pull_request: {
    head: { sha: head, repo: { full_name: fork ? 'fork/fixture' : slug } },
    base: { sha: base, repo: { full_name: slug } },
  }, repository: { full_name: slug, private: privateRepo } }));
  const env = { ...process.env, GITHUB_REPOSITORY: slug, GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_WORKSPACE: workspace, GITHUB_EVENT_PATH: eventPath, GITHUB_SHA: head,
    GITHUB_STEP_SUMMARY: join(dir, 'summary.md'), GITHUB_OUTPUT: join(dir, 'output'),
    GITHUB_API_URL: 'https://api.github.com', RUNNER_TEMP: dir, VR_TOKEN: 'fixture-comment-token',
    GITHUB_RUN_ID: '123', VR_PROOF: 'false', VR_SARIF: 'true' };
  const calls = [];
  const comments = [];
  const fetch = async (url, options) => {
    const path = new URL(url).pathname;
    calls.push(options.method);
    if (path === '/repos/' + slug + '/pulls/7') return Response.json({
      head: { sha: head, repo: { full_name: slug } },
      base: { sha: staleBase ? 'f'.repeat(40) : base, repo: { full_name: slug, private: currentPrivate } },
    });
    if (options.method === 'GET') return Response.json(comments);
    const { body } = JSON.parse(options.body);
    if (options.method === 'POST') {
      comments.push({ id: 41, body, user: { login: 'github-actions[bot]', type: 'Bot' } });
    } else {
      assert.equal(path, '/repos/' + slug + '/issues/comments/41');
      comments[0].body = body;
    }
    return new Response(null, { status: 200 });
  };
  return { env, fetch, calls, comments };
}

test('advisory check publishes SARIF and deep race updates the same PR comment before the gate', async t => {
  const { env, fetch, calls, comments } = fixture(t);
  env.VR_PROOF = 'true';
  let race = output(broken, 1);
  const command = [];
  const install = async () => async args => {
    command.push(args);
    return args[0] === 'check' ? output(sarif, 1) : race;
  };
  assert.equal(await runAction(env, { install, fetch }), 1);
  assert.match(comments[0].body, /1 of 2 orders tried broke the rule/);
  assert.match(comments[0].body, /1\. Alice calls public\.credit\(1\)\.\n2\. Request B calls public\.credit\(1\) while Alice’s transaction is still open/);
  assert.match(comments[0].body, /<details>\n<summary>Race proof<\/summary>[\s\S]*A:issue0 A:issue1 B:issue1 B:resume1\.2/);
  assert.match(comments[0].body, /recorded\. \\<details\\> &#64;someone עברית/);
  assert.match(comments[0].body, /\*\*Fix:\*\*/);
  assert.doesNotMatch(comments[0].body, /ignored private source text/);
  assert.deepEqual(command, [['check', '.', '--format', 'sarif'], ['race', '--deep', '--spec', 'viberaven.race.json', '--proof', '--yes', '--json', '--quiet']]);
  const outputs = readFileSync(env.GITHUB_OUTPUT, 'utf8');
  const file = /^sarif-file=(.+)$/m.exec(outputs)[1].trim();
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).runs[0].results.length, 1);
  const raw = /^sarif-raw=(.+)$/m.exec(outputs)[1].trim();
  assert.deepEqual(JSON.parse(readFileSync(raw, 'utf8')), sarif);

  race = output(held, 0, 'Add this line to your PR description: ' + prLine + '\n');
  assert.equal(await runAction(env, { install, fetch }), 0);
  assert.equal(await runAction(env, { install, fetch }), 0);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /Held in 3 of 3 orders/);
  assert.ok(comments[0].body.includes('[View race proof](' + record + ')'));
  assert.doesNotMatch(comments[0].body, /claim\/fake-claim/);
  assert.deepEqual(calls.filter(method => method !== 'GET'), ['POST', 'PATCH']);
});

test('missing or ambiguous race reports pass with a no-verdict comment', async t => {
  const { env, fetch, comments } = fixture(t);
  for (const failed of [output({ complete: false }, 2), output({}, 1), output({ ...held, exhausted: false })]) {
    const install = async () => async args => args[0] === 'check' ? output(sarif, 1) : failed;
    assert.equal(await runAction(env, { install, fetch }), 0);
    assert.match(comments[0].body, /No verdict/);
    assert.doesNotMatch(comments[0].body, /Proof Record:/);
  }
});

test('an unreadable trace preserves the broken verdict and spec-based story', () => {
  const report = raceReport(output({ ...broken, recordSHA256: 'record', shortestBroken: { ...broken.shortestBroken, k: 0 } }, 1),
    false, { specBytes: Buffer.from(raceSpec), readRecords: () => { throw new Error('File unavailable'); } });
  assert.equal(report.verdict, 'Broken');
  assert.match(report.witness.story.steps[0], /Alice calls public\.credit/);
  assert.doesNotMatch(report.witness.story.outcome, /requests committed/);
});

test('missing installation clears a stale verdict and comment failures do not mask a broken order', async t => {
  const { env, fetch, comments } = fixture(t);
  const brokenInstall = async () => async args => args[0] === 'check' ? output(sarif) : output(broken, 1);
  assert.equal(await runAction(env, { install: brokenInstall, fetch }), 1);
  assert.equal(await runAction(env, { install: async () => { throw new Error('fixture outage'); }, fetch }), 0);
  assert.match(comments[0].body, /No verdict/);
  assert.equal(await runAction(env, { install: brokenInstall, fetch: async () => new Response(null, { status: 403 }) }), 1);
});

test('skips race on non-migration changes, and runs locally on forks and private repos', async t => {
  for (const controls of [{ changed: false }, { fork: true }, { privateRepo: true }]) {
    const { env, fetch, comments } = fixture(t, controls);
    const commands = [];
    const install = async () => async args => {
      commands.push(args);
      return args[0] === 'check' ? output(sarif) : output(broken, 1);
    };
    assert.equal(await runAction(env, { install, fetch }), controls.changed === false ? 0 : 1);
    assert.deepEqual(commands.slice(1), controls.changed === false ? [] : [['race', '--deep', '--spec', 'viberaven.race.json', '--json', '--quiet']]);
    if (controls.fork) assert.equal(comments.length, 0);
  }
});

test('rejects linked CLI output paths before launching the scanner', async t => {
  const { env, fetch, comments } = fixture(t);
  const target = join(env.RUNNER_TEMP, 'redirected');
  mkdirSync(target);
  symlinkSync(target, join(env.GITHUB_WORKSPACE, '.viberaven'), 'junction');
  let called = false;
  const install = async () => { called = true; };
  assert.equal(await runAction(env, { install, fetch }), 0);
  assert.equal(called, false);
  assert.match(comments[0].body, /No verdict/);
});

test('a public event rerun after the repo became private runs a local race', async t => {
  const { env, fetch, comments } = fixture(t, { currentPrivate: true });
  env.VR_PROOF = 'true';
  const commands = [];
  const install = async () => async args => {
    commands.push(args);
    return args[0] === 'check' ? output(sarif) : output(held);
  };
  assert.equal(await runAction(env, { install, fetch }), 0);
  assert.deepEqual(commands[1], ['race', '--deep', '--spec', 'viberaven.race.json', '--json', '--quiet']);
  assert.match(comments[0].body, /Race passed/);
  assert.doesNotMatch(comments[0].body, /https:\/\/viberaven\.dev\/p\//);
});

test('an old base comparison leaves the current PR comment alone', async t => {
  const { env, fetch, comments } = fixture(t, { staleBase: true });
  const commands = [];
  const install = async () => async args => {
    commands.push(args);
    return args[0] === 'check' ? output(sarif) : output(held);
  };
  assert.equal(await runAction(env, { install, fetch }), 0);
  assert.deepEqual(commands[1], ['race', '--deep', '--spec', 'viberaven.race.json', '--json', '--quiet']);
  assert.deepEqual(comments, []);
});

test('a migration modified after checkout cannot produce a PR race verdict', async t => {
  const { env, fetch, comments } = fixture(t, { dirty: true });
  const commands = [];
  const install = async () => async args => {
    commands.push(args);
    return args[0] === 'check' ? output(sarif) : output(broken, 1);
  };
  assert.equal(await runAction(env, { install, fetch }), 0);
  assert.deepEqual(commands, [['check', '.', '--format', 'sarif']]);
  assert.match(comments[0].body, /No verdict/);
});

test('a passing PR links to its run proof when private or the public upload is disabled', async t => {
  for (const privateRepo of [true, false]) {
    const { env, fetch, comments } = fixture(t, { privateRepo });
    const commands = [];
    const install = async () => async args => {
      commands.push(args);
      return args[0] === 'check' ? output(sarif) : output({ ...held, totalInterleavings: '12' });
    };
    assert.equal(await runAction(env, { install, fetch }), 0);
    assert.deepEqual(commands[1], ['race', '--deep', '--spec', 'viberaven.race.json', '--json', '--quiet']);
    assert.match(comments[0].body, /Held in 12 of 12 orders \(3 executed, 0 broken\)/);
    assert.ok(comments[0].body.includes('[View race proof](https://github.com/' + slug + '/actions/runs/123)'));
    const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
    assert.match(summary, /3 executed, 0 broken/);
    assert.doesNotMatch(summary, /\[View race proof\]/);
  }
});

test('an unknown SQL shape gets a migration load result and no race verdict', async t => {
  const { env, fetch, comments } = fixture(t, { spec: false });
  const commands = [];
  const install = async () => async args => {
    commands.push(args);
    return args[0] === 'check' ? output(sarif) : output({ loads: true, status: 'loaded' });
  };
  assert.equal(await runAction(env, { install, fetch }), 0);
  assert.deepEqual(commands, [['check', '.', '--format', 'sarif'], ['race', '--load-only', '--json', '--quiet']]);
  assert.match(comments[0].body, /Migration load: passed/);
  assert.match(comments[0].body, /No verdict/);
  assert.match(comments[0].body, /Add a reviewed `viberaven\.race\.json`/);
});

test('a partial migration schema cannot produce a proof or a blocking verdict', async t => {
  const { env, fetch, comments } = fixture(t);
  for (const race of [
    output({ ...broken, schemaConfidence: 'conditional' }, 1),
    output({ ...held, skippedMigrations: [{}] }),
  ]) {
    const install = async () => async args => args[0] === 'check' ? output(sarif) : race;
    assert.equal(await runAction(env, { install, fetch }), 0);
    assert.match(comments[0].body, /No verdict/);
    assert.match(comments[0].body, /full migration schema/);
    assert.doesNotMatch(comments[0].body, /View race proof/);
  }
});

test('public default never asks to upload proof or SARIF', async t => {
  const { env, fetch, comments } = fixture(t);
  delete env.VR_PROOF;
  delete env.VR_SARIF;
  const commands = [];
  await runAction(env, { fetch, install: async () => async args => {
    commands.push(args);
    return args[0] === 'check' ? output(sarif) : output(held);
  } });
  assert(!commands.flat().includes('--proof'));
  assert.doesNotMatch(readFileSync(env.GITHUB_OUTPUT, 'utf8'), /^sarif-file=/m);
  const body = comments[0].body;
  assert.equal(body.match(/npx -y viberaven init --ci/g)?.length, 1);
  assert.match(body, /<summary>Race proof<\/summary>/);
});

test('counter inference refuses mismatched rows, changed semantics and multiple functions', () => {
  const sql = `CREATE FUNCTION public.credit(amount int) RETURNS void LANGUAGE plpgsql AS $fn$
    DECLARE prior int;
    BEGIN
      SELECT balance INTO prior FROM public.accounts WHERE id = 1;
      UPDATE public.accounts SET balance = prior + amount WHERE id = 1;
    END;
  $fn$;`;
  const found = inferCounterRace(sql);
  assert.match(found.fix, /balance = balance \+ amount/);
  assert.match(found.spec.setup, /attname = 'amount'/);
  assert.match(found.spec.setup, /l\.lanname = 'plpgsql'/);
  assert.deepEqual(found.spec.requests.map(request => request.statements),
    [['SELECT public.credit(1::integer)'], ['SELECT public.credit(1::integer)']]);
  assert.equal(inferCounterRace(sql.replace('prior + amount WHERE id = 1', 'prior + amount WHERE id = 2')), undefined);
  assert.equal(inferCounterRace(sql.replace('RETURNS void', 'RETURNS void SECURITY DEFINER')), undefined);
  assert.equal(inferCounterRace(sql + sql), undefined);
});

test('an inferred race cannot pass if either call rolled back', () => {
  const input = Buffer.from(JSON.stringify({ iso: 'read committed', committed: [false, true] }) + '\n');
  const report = raceReport(output({
    ...held, tested: 1, recordSHA256: createHash('sha256').update(input).digest('hex'),
  }), false, { inferred: true, readRecords: () => input });
  assert.equal(report.verdict, 'No verdict');
});
