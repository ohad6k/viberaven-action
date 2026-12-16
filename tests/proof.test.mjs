import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { installCli, runnerEnvironment } from '../src/cli.mjs';
import { runAction } from '../src/index.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const repo = 'viberaven-fixtures/credits';
const id = 'pr_ABCDEFGHIJKL';
const record = 'https://viberaven.dev/p/' + id;
const prLine = 'Proven by VibeRaven, every order holds: ' + record;

test('local runner: pinned CLI 2.0.0 produces broken, holds and no verdict on a fixture PR', { timeout: 480_000 }, async t => {
  assert.match(process.version, /^v24\./, 'Run with Node.js 24');
  const dir = mkdtempSync(join(tmpdir(), 'vr-action-proof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const workspace = join(dir, 'repo');
  mkdirSync(workspace);
  cpSync(join(fixtures, 'supabase'), join(workspace, 'supabase'), { recursive: true });
  copyFileSync(join(fixtures, 'viberaven.race.json'), join(workspace, 'viberaven.race.json'));
  writeFileSync(join(workspace, '.gitignore'), '.viberaven/\nPROOF.md\n');
  const git = (...args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.test');
  git('remote', 'add', 'origin', 'https://github.com/' + repo + '.git');
  git('add', '--', '.gitignore', 'supabase/migrations/001_accounts.sql', 'viberaven.race.json');
  git('commit', '-qm', 'Base');
  const base = git('rev-parse', 'HEAD');

  const uploads = [];
  const proofApi = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/api/proofs') {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    uploads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    response.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
      id, url: record, badge_url: record + '/badge.svg', claim_url: null, claim_policy: 'github_push',
      expires_at: '2030-01-01T00:00:00.000Z',
    }));
  });
  proofApi.listen(0, '127.0.0.1');
  await once(proofApi, 'listening');
  t.after(() => proofApi.close());
  const proofOrigin = 'http://127.0.0.1:' + proofApi.address().port;

  const env = {
    ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: repo, GITHUB_WORKSPACE: workspace,
    GITHUB_EVENT_PATH: join(dir, 'event.json'), GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
    GITHUB_OUTPUT: join(dir, 'output'), GITHUB_API_URL: 'https://api.github.com', RUNNER_TEMP: dir,
    VR_COMMENT: 'true', VR_SARIF: 'true', VR_PROOF: 'true', VR_TOKEN: 'fixture-action-token',
  };
  const binDir = join(dir, 'cli');
  mkdirSync(binDir);
  const childEnv = runnerEnvironment(env, workspace, binDir);
  for (const name of ['VR_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'NODE_OPTIONS', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN']) {
    assert.equal(childEnv[name], undefined);
  }
  // Before publication, resolve the sessions dependency from the same local release tarballs.
  const scopedRegistry = process.env.VIBERAVEN_TEST_REGISTRY;
  if (scopedRegistry) {
    assert.match(scopedRegistry, /^http:\/\/127\.0\.0\.1:\d+\/?$/);
    writeFileSync(join(binDir, 'user.npmrc'), '@viberaven:registry=' + scopedRegistry + '\n');
  }
  const localArchive = process.env.VIBERAVEN_TEST_CLI_TARBALL;
  const fetchArchive = localArchive ? async () => new Response(readFileSync(localArchive)) : globalThis.fetch;
  const cli = await installCli(binDir, workspace, { ...childEnv, VIBERAVEN_API_URL: proofOrigin }, fetchArchive);
  const commands = [];
  let rawRace;
  const install = async () => async args => {
    commands.push(args);
    const result = await cli(args);
    if (args[0] === 'race') rawRace = result;
    return result;
  };

  let head;
  const comments = [];
  const writes = [];
  const fetch = async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/repos/' + repo + '/pulls/7') return Response.json({
      head: { sha: head, repo: { full_name: repo } }, base: { sha: base, repo: { full_name: repo, private: false } },
    });
    if (path === '/repos/' + repo + '/issues/7/comments' && options.method === 'GET') return Response.json(comments);
    if (path === '/repos/' + repo + '/issues/7/comments' && options.method === 'POST') {
      comments.push({ id: 41, body: JSON.parse(options.body).body, user: { login: 'github-actions[bot]', type: 'Bot' } });
    } else if (path === '/repos/' + repo + '/issues/comments/41' && options.method === 'PATCH') {
      comments[0].body = JSON.parse(options.body).body;
    } else {
      assert.fail('Unexpected GitHub request');
    }
    writes.push(options.method);
    return new Response(null, { status: 200 });
  };

  async function run(headLabel) {
    git('add', '--', 'supabase/migrations/002_credit.sql');
    git('commit', '-qm', headLabel);
    head = git('rev-parse', 'HEAD');
    env.GITHUB_SHA = head;
    writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify({ number: 7, repository: { private: false },
      pull_request: { base: { sha: base, repo: { full_name: repo } }, head: { sha: head, repo: { full_name: repo } } } }));
    return runAction(env, { install, fetch });
  }
  const migration = join(workspace, 'supabase/migrations/002_credit.sql');
  const proof = join(workspace, 'PROOF.md');
  copyFileSync(join(fixtures, '002_broken.sql'), migration);
  assert.equal(await run('Broken migration'), 1, 'Broken must gate');
  assert.equal(rawRace.status, 1);
  const broken = JSON.parse(rawRace.stdout);
  assert.equal(broken.shortestBroken.provedShortest, true);
  assert.match(comments[0].body, /Shortest broken order \(read committed\)/);
  assert.match(comments[0].body, /1\. (Alice|Bob) calls public\.credit\(1\)/);
  assert.match(comments[0].body, /Both requests committed/);
  assert.match(comments[0].body, /combine the read and write on public.accounts into one atomic UPDATE/);
  assert.match(comments[0].body, /<summary>Race proof<\/summary>[\s\S]*A:issue0 /);
  assert.equal(uploads.length, 0);
  assert.ok(!existsSync(proof));
  t.diagnostic('Broken exit 1. ' + broken.broken + ' of ' + broken.tested + ' orders broke the rule.');

  copyFileSync(join(fixtures, '002_fixed.sql'), migration);
  assert.equal(await run('Fixed migration'), 0);
  assert.equal(rawRace.status, 0);
  const held = JSON.parse(rawRace.stdout);
  assert.equal(held.exhausted, true);
  assert.equal(held.broken, 0);
  assert.equal(uploads.length, 1);
  const payload = uploads[0];
  assert.equal(payload.tool_version, '2.0.0');
  assert.equal(payload.mode, 'deep');
  assert.equal(payload.verdict, 'holds');
  assert.equal(payload.repo_key, createHash('sha256').update('viberaven:proof-repo:v1\0' + repo).digest('hex'));
  for (const name of ['repo', 'commit', 'oidc_token', 'claims', 'certificate']) assert.ok(!Object.hasOwn(payload, name));
  assert.ok(comments[0].body.includes('[View race proof](' + record + ')'));
  assert.ok(readFileSync(proof, 'utf8').includes(prLine));
  assert.deepEqual(writes, ['POST', 'PATCH']);
  assert.equal(comments.length, 1);
  t.diagnostic('Fixed exit 0 across ' + held.totalInterleavings + ' orders. Comment 41 updated. ' + prLine);

  writeFileSync(migration, 'CREATE THIS IS NOT A MIGRATION;\n');
  assert.equal(await run('Unsupported migration'), 0);
  assert.equal(rawRace.status, 2);
  assert.equal(uploads.length, 1);
  assert.match(comments[0].body, /No verdict/);
  assert.ok(!comments[0].body.includes(record));
  assert.deepEqual(writes, ['POST', 'PATCH', 'PATCH']);
  assert.equal(comments.length, 1);
  assert.equal(commands.filter(args => args[0] === 'check').length, 3);
  const outputs = readFileSync(env.GITHUB_OUTPUT, 'utf8');
  const sarifPath = /^sarif-file=(.+)$/m.exec(outputs)[1].trim();
  const sarif = JSON.parse(readFileSync(sarifPath, 'utf8'));
  assert.equal(sarif.version, '2.1.0');
  t.diagnostic('Incomplete CLI exit 2 mapped to action exit 0. Generated SARIF ' + sarif.version + '.');
});
