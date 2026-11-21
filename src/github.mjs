import { readFileSync } from 'node:fs';

const sha = /^[a-f0-9]{40}$/;
export const marker = '<!-- viberaven-check -->';

export function pullRequest(env) {
  if (env.GITHUB_EVENT_NAME !== 'pull_request') return;
  const repo = env.GITHUB_REPOSITORY?.toLowerCase();
  if (!repo || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo)) return;
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const { number, pull_request: pr } = event;
  if (!Number.isSafeInteger(number) || number < 1 || !sha.test(pr?.head?.sha ?? '') ||
      !sha.test(pr?.base?.sha ?? '') || pr?.base?.repo?.full_name?.toLowerCase() !== repo) return;
  return { repo, number, head: pr.head.sha, base: pr.base.sha,
    sameRepo: pr.head.repo?.full_name?.toLowerCase() === repo,
    public: event.repository?.private === false && (env.GITHUB_SERVER_URL ?? 'https://github.com') === 'https://github.com' };
}

export function runUrl(pr, env) {
  if (!pr || !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID ?? '')) return;
  const server = URL.parse(env.GITHUB_SERVER_URL ?? 'https://github.com');
  if (server?.protocol === 'https:' && server.href === server.origin + '/') {
    return server.origin + '/' + pr.repo + '/actions/runs/' + env.GITHUB_RUN_ID;
  }
}

function githubRequest(pr, env, fetch) {
  const url = new URL(env.GITHUB_API_URL ?? 'https://api.github.com');
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !env.VR_TOKEN) {
    throw new Error('GitHub API unavailable');
  }
  const root = url.href.replace(/\/$/, '') + '/repos/' + pr.repo;
  const signal = AbortSignal.timeout(15_000);

  return async (path, method = 'GET', data) => {
    const response = await fetch(root + path, {
      method, signal, redirect: 'error',
      headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + env.VR_TOKEN,
        'content-type': 'application/json' },
      body: data && JSON.stringify(data),
    });
    if (method === 'GET' && response.ok) return response.json();
    await response.body?.cancel();
    if (!response.ok) throw new Error('GitHub API unavailable');
  };
}

export async function confirmPublicHead(pr, env, fetch) {
  const current = await githubRequest(pr, env, fetch)('/pulls/' + pr.number);
  return current.head?.sha === pr.head && current.base?.sha === pr.base &&
    current.head.repo?.full_name?.toLowerCase() === pr.repo &&
    current.base.repo?.full_name?.toLowerCase() === pr.repo && current.base.repo.private === false;
}

export async function upsertComment(pr, body, env, fetch) {
  const request = githubRequest(pr, env, fetch);
  const comments = '/issues/' + pr.number + '/comments';
  // An old workflow rerun must not overwrite feedback for a newer PR comparison.
  const stillCurrent = async () => {
    const current = await request('/pulls/' + pr.number);
    return current.head?.sha === pr.head && current.base?.sha === pr.base;
  };
  for (let page = 1; ; page++) {
    const entries = await request(comments + '?per_page=100&page=' + page);
    const existing = entries.find(entry => entry.user?.login === 'github-actions[bot]' &&
      entry.user.type === 'Bot' && entry.body?.split(/\r?\n/, 1)[0] === marker &&
      Number.isSafeInteger(entry.id) && entry.id > 0);
    if (existing) {
      if (existing.body !== body && await stillCurrent()) await request('/issues/comments/' + existing.id, 'PATCH', { body });
      return;
    }
    if (entries.length < 100) {
      if (await stillCurrent()) await request(comments, 'POST', { body });
      return;
    }
  }
}
