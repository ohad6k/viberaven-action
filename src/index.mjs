import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installCli, runnerEnvironment } from './cli.mjs';
import { confirmPublicHead, marker, pullRequest, runUrl, upsertComment } from './github.mjs';
import { checkReport, loadReport, raceReport } from './reports.mjs';
import { inferCounterRace } from './infer-race.mjs';
import { raceCoverage } from './race-story.mjs';

const spec = 'viberaven.race.json';

function output(env, line) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, line + '\n');
}

function migrationStatus(workspace, pr, env, mergeSha) {
  if (!pr) return { state: 'unchanged' };
  const gitOptions = {
    cwd: workspace, env, encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'],
  };
  const checkout = execFileSync('git', ['rev-parse', 'HEAD'], gitOptions).trim();
  if (checkout !== pr.head && checkout !== mergeSha) throw new Error('Unexpected pull request checkout');
  const result = spawnSync('git', ['diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv',
    pr.base + '...HEAD', '--', 'supabase/migrations/'], { ...gitOptions, timeout: 10_000 });
  if (result.status !== 0) throw new Error('Pull request diff unavailable');
  const files = result.stdout.split('\0').filter(path => path.startsWith('supabase/migrations/') && path.endsWith('.sql'));
  if (!files.length) return { state: 'unchanged' };
  const localEdits = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching',
    '--', 'supabase/migrations/', spec], gitOptions);
  return localEdits ? { state: 'dirty' } : { state: 'changed', files };
}

function assertPlainPath(path, recursive = false) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() && !info.isDirectory()) throw new Error('Linked or special CLI path');
  if (recursive && info.isDirectory()) {
    for (const name of readdirSync(path)) assertPlainPath(join(path, name), true);
  }
}

function boundedRead(file, limit) {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info?.isFile() && info.size <= limit) return readFileSync(file);
}

const markdown = text => text.replace(/&/g, '&amp;').replace(/@/g, '&#64;')
  .replace(/([\\`*_[\]<>~|])/g, '\\$1');
function summary(check, race, detail, { load, inferred, comment = false, evidenceUrl } = {}) {
  const lines = [];
  const story = race.witness?.story;
  if (race.verdict === 'Broken') {
    lines.push('**Race found a broken rule**', '');
    if (inferred) lines.push(markdown(inferred.impact));
    else if (race.rule) lines.push('Rule that broke: ' + markdown(race.rule));
    if (inferred || story?.fix.guidance) lines.push('', '**Fix:** ' + markdown(inferred?.fix ?? story.fix.guidance));
    else lines.push('', 'Review the overlapping requests in the recorded order.');
    if (story?.steps.length) lines.push('', ...story.steps.map((step, i) => (i + 1) + '. ' + markdown(step)));
    if (story?.outcome) lines.push('', markdown(story.outcome));
  } else if (race.verdict === 'Holds') {
    lines.push('**Race passed**', '', inferred
      ? 'Both calls changed ' + markdown(inferred.target) + ' in the orders checked.'
      : race.rule ? markdown(race.rule) : 'The tested rule held.');
  } else {
    lines.push('**Race: No verdict.** ' + (detail || 'The race could not run.'));
  }

  if (race.verdict !== 'No verdict') {
    lines.push('', '<details>', '<summary>Race proof</summary>', '', raceCoverage(race), '');
    if (inferred) lines.push('One synthetic row at read committed. Both calls run as postgres.', '');
    if (race.witness) {
      const { heading, isolation, order } = race.witness;
      lines.push(heading + ' (' + isolation + ')', '', '```text', order, '```', '');
    }
    const url = race.proofUrl ?? (comment ? evidenceUrl : undefined);
    if (url) lines.push('[View race proof](' + url + ')', '');
    lines.push('</details>');
    if (detail) lines.push('', detail);
  }
  if (load) lines.push('', load);
  lines.push('', check ? 'Static check (advisory): ' + check.found + (check.found === 1 ? ' finding' : ' findings') +
    (comment ? '.' : ', ' + check.located + ' with source locations.') : 'Static check unavailable.');
  if (comment) lines.push('', '<sub>VibeRaven checks database changes on PRs. Add it with `npx -y viberaven init --ci`.</sub>');
  return lines.join('\n') + '\n';
}

async function attempt(run) {
  try { return await run(); }
  catch { return undefined; }
}

export async function runAction(env, { install = installCli, fetch = globalThis.fetch } = {}) {
  if (env.GITHUB_EVENT_NAME === 'pull_request_target') {
    console.warn('::warning::VibeRaven uses pull_request for PR checks. No verdict.');
    return 0;
  }
  const pr = await attempt(() => pullRequest(env));
  if (env.GITHUB_EVENT_NAME === 'pull_request' && !pr) {
    console.warn('::warning::VibeRaven could not read pull request metadata. No verdict.');
    return 0;
  }
  let check;
  let race = { verdict: 'No verdict' };
  let detail;
  let load;
  let inferred;

  try {
    const workspace = realpathSync(env.GITHUB_WORKSPACE ?? process.cwd());
    // The npm CLI writes under .viberaven and reads SQL/specs from the checkout.
    assertPlainPath(join(workspace, '.viberaven'), true);
    assertPlainPath(join(workspace, 'supabase'));
    assertPlainPath(join(workspace, 'supabase', 'migrations'), true);
    const specInfo = lstatSync(join(workspace, spec), { throwIfNoEntry: false });
    if (specInfo && !specInfo.isFile()) throw new Error('Race spec must be a regular file');
    const temp = realpathSync(env.RUNNER_TEMP ?? tmpdir());
    const directory = mkdtempSync(join(temp, 'viberaven-cli-'));
    try {
      const safeEnv = runnerEnvironment(env, workspace, directory);
      const run = await install(directory, workspace, safeEnv);
      check = checkReport(await attempt(() => run(['check', '.', '--format', 'sarif'])));
      if (check) {
        await attempt(() => {
          const sarif = mkdtempSync(join(temp, 'viberaven-sarif-'));
          const raw = join(sarif, 'viberaven.sarif');
          writeFileSync(raw, JSON.stringify(check.raw) + '\n', { flag: 'wx' });
          output(env, 'sarif-raw=' + raw);
          if (env.VR_SARIF === 'true' && (!pr || pr.sameRepo)) {
            const located = join(sarif, 'viberaven-code-scanning.sarif');
            writeFileSync(located, JSON.stringify(check.sarif) + '\n', { flag: 'wx' });
            output(env, 'sarif-file=' + located);
          }
        });
      }
      const changes = await attempt(() => migrationStatus(workspace, pr, safeEnv, env.GITHUB_SHA));
      if (changes?.state === 'changed') {
        if (!specInfo && changes.files.length === 1) {
          const sql = boundedRead(join(workspace, changes.files[0]), 32 * 1024)?.toString('utf8');
          if (sql) inferred = inferCounterRace(sql);
        }
        if (specInfo || inferred) {
          const specPath = inferred ? join(directory, spec) : spec;
          if (inferred) writeFileSync(specPath, JSON.stringify(inferred.spec) + '\n', { flag: 'wx' });
          const proofRequested = !inferred && pr.sameRepo && pr.public && env.VR_PROOF === 'true';
          const proof = proofRequested && await attempt(() => confirmPublicHead(pr, env, fetch));
          const args = ['race', '--deep', '--spec', specPath, ...(proof ? ['--proof', '--yes'] : []), '--json', '--quiet'];
          const specBytes = await attempt(() => boundedRead(inferred ? specPath : join(workspace, spec), 64 * 1024));
          const result = await attempt(() => run(args));
          race = raceReport(result, proof, { specBytes, inferred: Boolean(inferred), readRecords: () => {
            const outputDir = join(workspace, '.viberaven');
            const raceDir = join(outputDir, 'race');
            for (const path of [outputDir, raceDir]) {
              if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
            }
            return boundedRead(join(raceDir, 'report.records.jsonl'), 16 * 1024 * 1024);
          } });
          if (race.verdict === 'No verdict') detail = race.detail ?? (inferred
            ? 'Could not replay the migrations and exercise both inferred calls. Review the SQL or add a race spec.'
            : 'The deep run could not complete. Check the migrations and race spec.');
          if (proofRequested && race.verdict === 'Holds' && !race.proofUrl) detail = 'A public Proof Record was unavailable.';
        } else {
          const loaded = loadReport(await attempt(() => run(['race', '--load-only', '--json', '--quiet'])));
          load = loaded ? 'Migration load: passed.' : 'Migration load: could not replay all migrations.';
          detail = 'No supported counter function could be inferred. Add a reviewed `' + spec + '` to test this change.';
        }
      } else if (changes?.state === 'unchanged') {
        detail = pr ? 'No Supabase migration SQL changed.' : 'Race runs on migration pull requests.';
      } else if (changes?.state === 'dirty') {
        detail = 'The migration or spec files differ from the checked-out commit.';
      } else {
        detail = 'Could not compare the PR commits. Check out the PR with fetch-depth: 0.';
      }
    } finally {
      await attempt(() => rmSync(directory, { recursive: true, force: true }));
    }
  } catch {
    detail = 'The pinned VibeRaven CLI could not complete.';
  }

  await attempt(() => {
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary(check, race, detail, { load, inferred }));
  });
  if (pr?.sameRepo && env.VR_COMMENT !== 'false') {
    const body = summary(check, race, detail, { load, inferred, comment: true, evidenceUrl: runUrl(pr, env) });
    try { await upsertComment(pr, marker + '\n' + body, env, fetch); }
    catch { console.warn('::warning::VibeRaven PR comment unavailable. See the job summary.'); }
  }
  return race.verdict === 'Broken' ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const status = Number(process.versions.node.split('.')[0]) >= 24
    ? await runAction(process.env)
    : (console.warn('::warning::VibeRaven needs Node.js 24. No verdict.'), 0);
  if (process.env.GITHUB_OUTPUT) output(process.env, 'exit-code=' + status);
  else process.exitCode = status;
}
