// Minimal GitHub REST client for the private `toeic-data` repo.
// `fetch` is injectable so the client can be tested with a mock API.
// The token is only ever placed in the Authorization header: it is never
// logged, never put in URLs, and never included in error messages.

import { base64ToUtf8, utf8ToBase64 } from './base64.js';

export class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
  }
}

/** True when the failure is "no connectivity" rather than an HTTP error. */
export function isNetworkError(e) {
  return !(e instanceof GitHubError);
}

const encPath = (p) => String(p).split('/').map(encodeURIComponent).join('/');

export function createGitHubClient({ owner, repo, branch = 'main', token, fetch: f = globalThis.fetch, baseUrl = 'https://api.github.com' }) {
  if (!owner || !repo) throw new Error('owner / repo are required');
  const repoBase = `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  async function request(method, url, { body, accept = 'application/vnd.github+json' } = {}) {
    const headers = { Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await f(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
    });
    if (!res.ok) {
      let msg = `${res.status}`;
      try {
        const j = await res.json();
        if (j && j.message) msg = `${res.status} ${j.message}`;
      } catch {
        /* ignore */
      }
      throw new GitHubError(res.status, `GitHub API ${method} failed: ${msg}`);
    }
    if (res.status === 204) return null;
    return accept.includes('raw') ? res.text() : res.json();
  }

  const contentsUrl = (path, withRef = true) =>
    `${repoBase}/contents/${encPath(path)}${withRef ? `?ref=${encodeURIComponent(branch)}` : ''}`;

  return {
    /** GET /repos/{owner}/{repo} */
    async testConnection() {
      const j = await request('GET', repoBase);
      return {
        full_name: j.full_name,
        private: !!j.private,
        default_branch: j.default_branch,
        can_push: j.permissions ? !!j.permissions.push : null,
      };
    },

    /** List a directory. Missing directory -> []. */
    async listDir(path) {
      try {
        const j = await request('GET', contentsUrl(path));
        return Array.isArray(j) ? j.map(({ name, path: p, sha, size, type }) => ({ name, path: p, sha, size, type })) : [];
      } catch (e) {
        if (e instanceof GitHubError && e.status === 404) return [];
        throw e;
      }
    },

    /** Read a UTF-8 text file. Returns {text, sha} or null when it does not exist. */
    async getFile(path) {
      let j;
      try {
        j = await request('GET', contentsUrl(path));
      } catch (e) {
        if (e instanceof GitHubError && e.status === 404) return null;
        throw e;
      }
      if (j.encoding === 'base64' && typeof j.content === 'string' && (j.content || j.size === 0)) {
        return { text: base64ToUtf8(j.content), sha: j.sha };
      }
      // Files > 1 MB come back with encoding "none": fetch the raw body instead.
      const text = await request('GET', contentsUrl(path), { accept: 'application/vnd.github.raw+json' });
      return { text, sha: j.sha };
    },

    /** Create (or update when `sha` is given) a file. */
    async putFile(path, text, message, sha) {
      const body = { message, content: utf8ToBase64(text), branch };
      if (sha) body.sha = sha;
      const j = await request('PUT', contentsUrl(path, false), { body });
      return { sha: j && j.content ? j.content.sha : null };
    },
  };
}
