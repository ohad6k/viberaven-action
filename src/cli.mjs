import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const registry = 'https://registry.npmjs.org';
const version = '1.13.0';
const integrity = 'sha512-S6J5U02vBBxyD5EiQTTcbrwF21+WAjS7Pr6pKEizHNZNBMuWY4PWPCskiwiqbwUBvPWXxijp4NCeNf2ihLLOtw==';
const processKeys = new Set([
  'CI', 'GITHUB_ACTIONS', 'HOME', 'LANG', 'LC_ALL', 'LOCALAPPDATA',
  'PROGRAMFILES', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'WINDIR',
]);

export function runnerEnvironment(env, workspace, toolDir) {
  const clean = Object.fromEntries(Object.entries(env).filter(([name]) => processKeys.has(name.toUpperCase())));
  const path = Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? '';
  const dirs = path.split(delimiter).filter(dir => {
    if (!isAbsolute(dir)) return false;
    const rel = relative(workspace, dir);
    return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep);
  });
  return { ...clean, PATH: [dirname(process.execPath), ...dirs].join(delimiter),
    GIT_CONFIG_GLOBAL: join(toolDir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
}

export async function installCli(directory, workspace, env, fetchArchive = fetch) {
  const deadline = Date.now() + 155_000;
  const budget = limit => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('VibeRaven job time budget exceeded');
    return Math.min(limit, left);
  };
  const response = await fetchArchive(registry + '/@viberaven/cli/-/cli-' + version + '.tgz', {
    redirect: 'error', signal: AbortSignal.timeout(budget(25_000)),
  });
  if (!response.ok || !response.body) throw new Error('Pinned CLI tarball unavailable');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw new Error('Pinned CLI tarball exceeds size cap');
    chunks.push(chunk);
  }
  const archive = Buffer.concat(chunks);
  if ('sha512-' + createHash('sha512').update(archive).digest('base64') !== integrity) {
    throw new Error('Pinned CLI failed integrity check');
  }
  const tarball = join(directory, 'cli.tgz');
  await writeFile(tarball, archive);

  const windows = process.platform === 'win32';
  const npmPath = windows ? join('node_modules', 'npm', 'bin', 'npm-cli.js') : 'npm';
  const npm = env.PATH.split(delimiter).map(dir => join(dir, npmPath)).find(existsSync);
  if (!npm) throw new Error('npm unavailable');
  const args = [
    'install', tarball, '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', '--no-bin-links',
    '--fetch-retries=0', '--prefix=' + directory, '--registry=' + registry,
    '--cache=' + join(directory, 'npm-cache'), '--userconfig=' + join(directory, 'user.npmrc'),
    '--globalconfig=' + join(directory, 'global.npmrc'),
  ];
  const options = { cwd: directory, env, timeout: budget(90_000), windowsHide: true };
  if (windows) await exec(process.execPath, [npm, ...args], options);
  else await exec(npm, args, options);

  const entry = join(directory, 'node_modules', '@viberaven', 'cli', 'dist', 'cli.js');
  if (!existsSync(entry)) throw new Error('Pinned CLI entry point unavailable');
  return async args => {
    try {
      const result = await exec(process.execPath, [entry, ...args], {
        cwd: workspace, env, timeout: budget(145_000), maxBuffer: 8 * 1024 * 1024, windowsHide: true,
      });
      return { ...result, status: 0 };
    } catch (error) {
      if (!Number.isInteger(error.code) || error.killed || error.signal) return;
      return { status: error.code, stdout: error.stdout, stderr: error.stderr };
    }
  };
}
