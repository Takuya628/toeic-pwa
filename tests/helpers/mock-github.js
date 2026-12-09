// In-memory fake of the parts of the GitHub REST API the app uses:
//   GET  /repos/{o}/{r}                       (private flag, 404 when missing)
//   GET  /repos/{o}/{r}/branches/{b}
//   GET  /repos/{o}/{r}/git/trees/{sha}?recursive=1
//   GET  /repos/{o}/{r}/contents/{path}       (default / object / raw media types)
//   PUT  /repos/{o}/{r}/contents/{path}       (422 when the file exists and no sha)
// Files are stored as UTF-8 text. Like GitHub, files over 1 MB are refused
// with the default media type, have empty `content` with the object media
// type, and are served in full with the raw media type.
//
// Commits: `files` is the live branch tip. Every GET of a branch snapshots the
// current files as an immutable commit (`commit-<branch>-<n>`, tree
// `tree-<branch>-<n>`); trees and `?ref=<commitSha>` reads are served from
// that snapshot, so the tip can move (files edited) while a client keeps
// reading the commit it pinned.

export const ONE_MB = 1024 * 1024;

export function mockGitHub({ owner = 'Takuya628', repo = 'toeic-data' } = {}) {
  const files = new Map(); // path -> text
  const calls = [];
  const state = {
    mode: 'ok', // ok | offline | 500 | 401 | 403 | lose-response
    private: true,
    repoExists: true,
    branches: new Set(['main']),
    truncated: false,
    largeThreshold: ONE_MB,
    onPut: null, // optional hook (path) => void, runs before a PUT is stored
  };
  const json = (status, body) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const commits = new Map(); // commitSha -> Map(path -> text)
  const trees = new Map(); // treeSha -> commitSha
  let commitSeq = 0;
  const shaOf = (path, map = files) => `sha-${path}-${Buffer.from(map.get(path) || '').length}-${hash(map.get(path) || '')}`;
  const hash = (t) => {
    let x = 0;
    for (let i = 0; i < t.length; i++) x = (x * 31 + t.charCodeAt(i)) >>> 0;
    return x.toString(16);
  };
  const repoPrefix = `/repos/${owner}/${repo}`;

  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    if (state.mode === 'offline') throw new TypeError('Failed to fetch');
    if (state.mode === '500') return json(500, { message: 'Server Error' });
    if (state.mode === '401') return json(401, { message: 'Bad credentials' });
    if (state.mode === '403') return json(403, { message: 'Resource not accessible by personal access token' });
    const u = new URL(url);
    const p = decodeURIComponent(u.pathname);
    if (!p.startsWith(repoPrefix) || !state.repoExists) return json(404, { message: 'Not Found' });
    const rest = p.slice(repoPrefix.length);
    const accept = (init.headers && init.headers.Accept) || '';

    if (rest === '') {
      return json(200, { full_name: `${owner}/${repo}`, private: state.private, default_branch: 'main', permissions: { push: true } });
    }
    let m = rest.match(/^\/branches\/(.+)$/);
    if (m) {
      if (!state.branches.has(m[1])) return json(404, { message: 'Branch not found' });
      const n = ++commitSeq;
      const commitSha = `commit-${m[1]}-${n}`;
      const treeSha = `tree-${m[1]}-${n}`;
      commits.set(commitSha, new Map(files));
      trees.set(treeSha, commitSha);
      return json(200, { name: m[1], commit: { sha: commitSha, commit: { tree: { sha: treeSha } } } });
    }
    m = rest.match(/^\/git\/trees\/(.+)$/);
    if (m) {
      const snap = commits.get(trees.get(m[1]) || m[1]);
      if (!snap) return json(404, { message: 'Not Found' });
      const blobs = [...snap.keys()].map((path) => ({ path, type: 'blob', sha: shaOf(path, snap), size: Buffer.from(snap.get(path)).length }));
      const dirs = [...new Set([...snap.keys()].flatMap((path) => {
        const parts = path.split('/');
        return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
      }))].map((path) => ({ path, type: 'tree', sha: `tree-${path}` }));
      return json(200, { sha: m[1], tree: [...dirs, ...blobs], truncated: state.truncated });
    }
    m = rest.match(/^\/contents\/(.+)$/);
    if (!m) return json(404, { message: 'Not Found' });
    const path = m[1];
    if (init.method === 'PUT') {
      const body = JSON.parse(init.body);
      if (u.searchParams.get('ref')) return json(400, { message: 'unexpected ref' });
      if (files.has(path) && !body.sha) return json(422, { message: '"sha" wasn\'t supplied.' });
      if (state.onPut) state.onPut(path);
      files.set(path, Buffer.from(body.content, 'base64').toString('utf8'));
      if (state.mode === 'lose-response') throw new TypeError('connection reset');
      return json(201, { content: { path, sha: shaOf(path) } });
    }
    const ref = u.searchParams.get('ref');
    let src = files;
    if (ref && commits.has(ref)) src = commits.get(ref);
    else if (ref && !state.branches.has(ref)) return json(404, { message: 'No commit found for the ref' });
    if (!src.has(path)) return json(404, { message: 'Not Found' });
    const text = src.get(path);
    const size = Buffer.from(text).length;
    const large = size > state.largeThreshold;
    if (accept.includes('raw')) return new Response(text, { status: 200 });
    if (large && !accept.includes('object')) {
      return json(403, { message: 'This API returns blobs up to 1 MB in size.', errors: [{ code: 'too_large' }] });
    }
    const content = large ? '' : Buffer.from(text).toString('base64').replace(/(.{60})/g, '$1\n'); // GitHub wraps base64
    return json(200, { type: 'file', encoding: large ? 'none' : 'base64', content, sha: shaOf(path, src), size, path });
  };
  return {
    fetch,
    files,
    calls,
    state,
    commits,
    setMode: (m2) => (state.mode = m2),
    puts: () => calls.filter((c) => c.init.method === 'PUT'),
  };
}
