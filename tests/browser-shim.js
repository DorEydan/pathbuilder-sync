// Test-only: loaded before the userscript in a plain browser tab (no userscript manager).
// Provides GM_* functions and an in-memory fake of the few GitHub git-data endpoints the script uses,
// persisted in localStorage so a page reload + re-inject keeps the "remote" state.
(function () {
  const LS_GH = '__fakegh', LS_GM = '__fakegm';
  const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) || d; } catch (e) { return d; } };
  const gm = load(LS_GM, {});
  window.GM_getValue = (k) => gm[k];
  window.GM_setValue = (k, v) => { gm[k] = v; localStorage.setItem(LS_GM, JSON.stringify(gm)); };
  window.GM_registerMenuCommand = () => {};

  const S = load(LS_GH, null) || { blobs: {}, trees: { t0: {} }, commits: { c0: { tree: 't0', message: 'init', parents: [] } }, refs: { 'heads/main': 'c0' } };
  const save = () => localStorage.setItem(LS_GH, JSON.stringify(S));
  save();
  const rnd = () => [...crypto.getRandomValues(new Uint8Array(20))].map((b) => b.toString(16).padStart(2, '0')).join('');
  async function blobSha(content) {
    const body = new TextEncoder().encode(content);
    const head = new TextEncoder().encode('blob ' + body.length + '\0');
    const all = new Uint8Array(head.length + body.length); all.set(head); all.set(body, head.length);
    return [...new Uint8Array(await crypto.subtle.digest('SHA-1', all))].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  const b64 = (s) => { const bytes = new TextEncoder().encode(s); let bin = ''; for (const b of bytes) bin += String.fromCharCode(b); return btoa(bin); };

  const ancestors = (sha) => { const out = new Set(); const st = [sha]; while (st.length) { const c = st.pop(); if (!c || out.has(c)) continue; out.add(c); st.push(...((S.commits[c] || {}).parents || [])); } return out; };
  async function handle(method, fullPath, body) {
    let m;
    const path = /^\/git\/trees\//.test(fullPath) ? fullPath : fullPath.split('?')[0];
    if (method === 'GET' && (m = /^\/compare\/(\w+)\.\.\.(\w+)$/.exec(path))) {
      if (m[1] === m[2]) return [200, { status: 'identical' }];
      if (ancestors(m[2]).has(m[1])) return [200, { status: 'ahead' }];
      if (ancestors(m[1]).has(m[2])) return [200, { status: 'behind' }];
      return [200, { status: 'diverged' }];
    }
    if (method === 'GET' && path === '') return [200, { private: true, permissions: { push: true } }];
    if (method === 'GET' && (m = /^\/git\/ref\/(heads\/.+)$/.exec(path))) return S.refs[m[1]] ? [200, { object: { sha: S.refs[m[1]] } }] : [404, { message: 'Not Found' }];
    if (method === 'GET' && (m = /^\/git\/matching-refs\/(heads\/.*)$/.exec(path))) return [200, Object.keys(S.refs).filter((r) => r.startsWith(m[1])).map((r) => ({ ref: 'refs/' + r, object: { sha: S.refs[r] } }))];
    if (method === 'GET' && (m = /^\/git\/commits\/(\w+)$/.exec(path))) { const c = S.commits[m[1]]; return c ? [200, { tree: { sha: c.tree }, message: c.message }] : [404, {}]; }
    if (method === 'GET' && (m = /^\/git\/trees\/(\w+)/.exec(path))) { const t = S.trees[m[1]]; return [200, { truncated: false, tree: Object.entries(t).map(([p, sha]) => ({ path: p, type: 'blob', sha })) }]; }
    if (method === 'GET' && (m = /^\/git\/blobs\/(\w+)$/.exec(path))) return [200, { content: b64(S.blobs[m[1]]), encoding: 'base64' }];
    if (method === 'POST' && path === '/git/blobs') { const sha = await blobSha(body.content); S.blobs[sha] = body.content; return [201, { sha }]; }
    if (method === 'POST' && path === '/git/trees') {
      const t = Object.assign({}, body.base_tree ? S.trees[body.base_tree] : {});
      for (const e of body.tree) {
        if (e.sha === null) { delete t[e.path]; continue; }
        let sha = e.sha;
        if (e.content !== undefined) { sha = await blobSha(e.content); S.blobs[sha] = e.content; }
        t[e.path] = sha;
      }
      const id = rnd(); S.trees[id] = t; return [201, { sha: id }];
    }
    if (method === 'POST' && path === '/git/commits') { const id = rnd(); S.commits[id] = { tree: body.tree, message: body.message, parents: body.parents }; return [201, { sha: id }]; }
    if (method === 'PATCH' && (m = /^\/git\/refs\/(heads\/.+)$/.exec(path))) {
      if (!S.refs[m[1]]) return [422, { message: 'Reference does not exist' }];
      if (!body.force && !S.commits[body.sha].parents.includes(S.refs[m[1]])) return [422, { message: 'Update is not a fast forward' }];
      S.refs[m[1]] = body.sha; return [200, { object: { sha: body.sha } }];
    }
    if (method === 'POST' && path === '/git/refs') { S.refs[body.ref.replace(/^refs\//, '')] = body.sha; return [201, {}]; }
    return [500, { message: 'fake: unhandled ' + method + ' ' + path }];
  }

  window.GM_xmlhttpRequest = (o) => {
    const path = o.url.replace(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+/, '');
    window.__fakeCalls = (window.__fakeCalls || 0) + 1;
    if (window.__fakeOffline) { setTimeout(() => o.onerror && o.onerror({}), 50); return; }
    setTimeout(async () => {
      const [status, json] = await handle(o.method, path, o.data ? JSON.parse(o.data) : null);
      save();
      o.onload({ status, responseText: JSON.stringify(json), responseHeaders: 'content-type: application/json\r\n' });
    }, window.__fakeLatency || 30);
  };

  // helpers to act as "another device"
  async function remoteCommit(files, message) {
    const head = S.refs['heads/main'];
    const [, t] = await handle('POST', '/git/trees', { base_tree: S.commits[head].tree, tree: files.map((f) => ({ path: f.path, mode: '100644', type: 'blob', content: f.content })) });
    const [, c] = await handle('POST', '/git/commits', { message, tree: t.sha, parents: [head] });
    S.refs['heads/main'] = c.sha; save();
  }
  window.__fake = {
    state: S,
    async putChar(id, name, level, device) {
      const save = JSON.stringify({ webID: id, characterName: name, characterLevel: level || 1 });
      const meta = JSON.stringify({ characterName: name, classLevel: 'Human Fighter ' + (level || 1), timestamp: Date.now(), webID: id, isStarbuilderCharacter: false });
      await remoteCommit([{ path: 'chars/' + id + '.json', content: JSON.stringify({ save, meta }) }], 'pbsync ' + (device || 'tablet') + ': update ' + name);
    },
    async presence(device) {
      const [, t] = await handle('POST', '/git/trees', { tree: [{ path: 'presence.json', content: '{}' }] });
      const info = { device, at: Date.now() };
      const [, c] = await handle('POST', '/git/commits', { message: JSON.stringify(info), tree: t.sha, parents: [] });
      S.refs['heads/presence/' + device] = c.sha; save();
    },
    remoteNames() {
      const t = S.trees[S.commits[S.refs['heads/main']].tree];
      return Object.entries(t).filter(([p]) => p.startsWith('chars/')).map(([p, sha]) => { const o = JSON.parse(S.blobs[sha]); return o.meta ? JSON.parse(o.meta).characterName : '(deleted)'; }).sort();
    },
  };
})();
