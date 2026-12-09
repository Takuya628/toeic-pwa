// Minimal GitHub REST client for the private `toeic-data` repo.
// `fetch` is injectable so the client can be tested with a mock API.
// The token is only ever placed in the Authorization header: it is never
// logged, never put in URLs, and never included in error messages.

import { base64ToUtf8, utf8ToBase64 } from './base64.js';

export class GitHubError extends Error {
  /**
   * @param {number} status HTTP status (0 for client-side checks)
   * @param {string} message never contains the token
   * @param {string|null} [kind] 'repo' | 'branch' | 'public-repo' | null
   */
  constructor(status, message, kind = null) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
    this.kind = kind;
  }
}

/** True when the failure is "no connectivity" rather than an HTTP error. */
export function isNetworkError(e) {
  return !(e instanceof GitHubError);
}

const encPath = (p) => String(p).split('/').map(encodeURIComponent).join('/');

/** GitHub owner / repo names are case-insensitive, branch names are not. */
export function sameTarget(a, b) {
  if (!a || !b) return false;
  return (
    String(a.owner).toLowerCase() === String(b.owner).toLowerCase() &&
    String(a.repo).toLowerCase() === String(b.repo).toLowerCase() &&
    String(a.branch) === String(b.branch)
  );
}

export const formatTarget = (t) => (t ? `${t.owner}/${t.repo}@${t.branch}` : '（送信先未記録）');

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

  /** `ref`: branch name by default, `false` for none, or a commit SHA to pin the read. */
  const contentsUrl = (path, ref = branch) =>
    `${repoBase}/contents/${encPath(path)}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`;

  async function getRepo() {
    let j;
    try {
      j = await request('GET', repoBase);
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) {
        throw new GitHubError(404, 'GitHub repository not found or not accessible', 'repo');
      }
      throw e;
    }
    return {
      full_name: j.full_name,
      private: j.private === true,
      default_branch: j.default_branch,
      can_push: j.permissions ? !!j.permissions.push : null,
    };
  }

  return {
    /** The destination this client reads from / writes to. */
    target: Object.freeze({ owner, repo, branch }),

    /** GET /repos/{owner}/{repo}. 404 -> GitHubError kind 'repo'. */
    getRepo,
    testConnection: getRepo,

    /**
     * Throws unless the repository is reachable AND private.
     * Used as a hard gate before any upload.
     */
    async assertPrivateRepo() {
      const info = await getRepo();
      if (info.private !== true) {
        throw new GitHubError(0, 'Refusing to use a public repository', 'public-repo');
      }
      return info;
    },

    /** GET /repos/{owner}/{repo}/branches/{branch}. 404 -> GitHubError kind 'branch'. */
    async getBranch() {
      let j;
      try {
        j = await request('GET', `${repoBase}/branches/${encPath(branch)}`);
      } catch (e) {
        if (e instanceof GitHubError && e.status === 404) {
          throw new GitHubError(404, 'GitHub branch not found', 'branch');
        }
        throw e;
      }
      const commit = (j && j.commit) || {};
      const treeSha = commit.commit && commit.commit.tree ? commit.commit.tree.sha : null;
      return { name: j.name, commitSha: commit.sha || null, treeSha: treeSha || commit.sha || null };
    },

    /**
     * Whole-repository listing via the Git Trees API (no 1,000 entries per
     * directory limit). `truncated` is true when GitHub cut the listing short.
     */
    async getTree(treeSha) {
      const j = await request('GET', `${repoBase}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`);
      const entries = Array.isArray(j && j.tree)
        ? j.tree.map(({ path, type, sha, size }) => ({ path, type, sha, size }))
        : [];
      return { entries, truncated: !!(j && j.truncated) };
    },

    /**
     * Read a UTF-8 text file. Returns {text, sha} or null when it does not exist.
     * The first request uses the `object` media type, which (unlike the default
     * one) also answers for 1-100 MB files - with an empty `content` - so we can
     * then fetch the body with the `raw` media type.
     * `opts.ref` pins BOTH requests to one commit SHA (default: the branch),
     * so the metadata (sha) and the body always come from the same snapshot.
     */
    async getFile(path, { ref } = {}) {
      const url = contentsUrl(path, ref || branch);
      let j;
      try {
        j = await request('GET', url, { accept: 'application/vnd.github.object+json' });
      } catch (e) {
        if (e instanceof GitHubError && e.status === 404) return null;
        throw e;
      }
      if (j.encoding === 'base64' && typeof j.content === 'string' && (j.content || j.size === 0)) {
        return { text: base64ToUtf8(j.content), sha: j.sha };
      }
      // Files > 1 MB come back with encoding "none" and empty content: fetch the raw body.
      const text = await request('GET', url, { accept: 'application/vnd.github.raw+json' });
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
