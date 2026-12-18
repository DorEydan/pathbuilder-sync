// Runs the sync engine as three fake devices against a throwaway branch of the real GitHub repo.
// Usage: GH_TOKEN=... node tests/sync.test.cjs [owner/repo]
'use strict';
const assert = require('node:assert/strict');
const core = require('../pathbuilder-sync.user.js');

const REPO = process.argv[2] || 'DorEydan/pathbuilder-characters';
const TOKEN = process.env.GH_TOKEN;
if (!TOKEN) { console.error('GH_TOKEN not set'); process.exit(2); }
const BRANCH = 'selftest-' + Date.now();
let calls = 0;

let status304 = 0;
async function http(method, url, body, headers) {
  calls++;
  const r = await fetch(url, {
    method,
    headers: Object.assign({ Authorization: 'Bearer ' + TOKEN, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' }, headers || {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 304) status304++;
  let json = null; try { json = await r.json(); } catch (e) { /* empty */ }
  const h = {}; r.headers.forEach((v, k) => { h[k.toLowerCase()] = v; });
  return { status: r.status, json, headers: h };
}
const api = (p) => 'https://api.github.com/repos/' + REPO + p;

let clock = Date.now();
function charRecords(id, name, extra, ts) {
  const save = JSON.stringify(Object.assign({ webID: id, characterName: name, characterLevel: 1 }, extra || {}));
  // Like Pathbuilder: a save is stamped with the saving device's current time (kept strictly increasing here).
  clock = Math.max(Date.now(), clock + 1);
  const meta = JSON.stringify({ characterName: name, classLevel: 'Human Fighter 1', timestamp: ts || clock, webID: id, isStarbuilderCharacter: false });
  return { save, meta };
}

function makeDevice(name, branch) {
  const snap = { saves: {}, saveIDs: {}, portraits: {}, folders: {}, customFiles: {}, customBGs: {} };
  let st = {};
  const logs = [];
  const local = {
    applyCalls: 0,
    async read() { return JSON.parse(JSON.stringify(snap)); },
    beforeApply: null, // test hook: simulate Pathbuilder saving between the sync's read and its write
    async apply(ops) {
      local.applyCalls++;
      if (local.beforeApply) { const f = local.beforeApply; local.beforeApply = null; f(); }
      for (const o of ops) if ('expect' in o && snap[o.store][o.key] !== o.expect) throw new core.LocalChanged();
      for (const o of ops) { if (o.value === null || o.value === undefined) delete snap[o.store][o.key]; else snap[o.store][o.key] = o.value; }
    },
  };
  const dev = {
    name, snap, logs, local,
    getState() { return st; },
    put(id, nm, extra, ts) { const r = charRecords(id, nm, extra, ts); snap.saves[id] = r.save; snap.saveIDs[id] = r.meta; },
    del(id) { delete snap.saves[id]; delete snap.saveIDs[id]; },
    names() { return Object.values(snap.saveIDs).map((m) => JSON.parse(m).characterName).sort(); },
    deps(extra) {
      return Object.assign({
        gh: core.makeGitHub(http, REPO, branch || BRANCH), local,
        state: { get: async () => st, set: async (v) => { st = JSON.parse(JSON.stringify(v)); } },
        device: name, log: (m) => logs.push(m),
      }, extra || {});
    },
    sync(mode, extra) { return core.sync(dev.deps(extra), mode || 'full'); },
  };
  return dev;
}

async function main() {
  // throwaway branch from main
  const main = await http('GET', api('/git/ref/heads/main'));
  assert.equal(main.status, 200, 'main branch readable');
  const mk = await http('POST', api('/git/refs'), { ref: 'refs/heads/' + BRANCH, sha: main.json.object.sha });
  assert.equal(mk.status, 201, 'create test branch');
  const results = [];
  const test = async (title, fn) => { try { await fn(); results.push(['PASS', title]); } catch (e) { results.push(['FAIL', title, e.stack || String(e)]); } };

  const A = makeDevice('legion'), B = makeDevice('9900'), C = makeDevice('tablet');
  try {
    await test('blob sha matches GitHub for unicode content', async () => {
      const content = JSON.stringify({ save: 'שלום 🐉 é', meta: null });
      const r = await http('POST', api('/git/blobs'), { content, encoding: 'utf-8' });
      assert.equal(r.json.sha, await core.gitBlobSha(content));
      assert.equal(await core.makeGitHub(http, REPO, BRANCH).getBlob(r.json.sha), content);
    });

    await test('new character uploads and reaches the other devices', async () => {
      A.put('id-x', 'Xena');
      A.snap.portraits['p-1'] = 'iVBORw0KGgoAAAANSUhEUg==';
      A.snap.folders['f-1'] = JSON.stringify({ uuid: 'f-1', name: 'Campaign' });
      const r = await A.sync();
      assert.equal(r.pushed.length, 3);
      await B.sync(); await C.sync();
      assert.deepEqual(B.names(), ['Xena']); assert.deepEqual(C.names(), ['Xena']);
      assert.equal(C.snap.portraits['p-1'], A.snap.portraits['p-1']);
      assert.equal(B.snap.saves['id-x'], A.snap.saves['id-x']);
    });

    await test('nothing changed -> no commit', async () => {
      const r = await A.sync();
      assert.equal(r.pushed.length + r.applied.length, 0);
    });

    await test('edit on one device arrives on the others', async () => {
      B.put('id-x', 'Xena', { characterLevel: 2, notes: 'עברית ok' });
      await B.sync();
      await A.sync(); await C.sync();
      assert.equal(JSON.parse(A.snap.saves['id-x']).characterLevel, 2);
      assert.equal(JSON.parse(C.snap.saves['id-x']).notes, 'עברית ok');
    });

    await test('push mode uploads but does not apply remote; reports pending', async () => {
      A.put('id-y', 'Yorick');
      const r = await A.sync('push');
      assert.deepEqual(r.pushed, ['chars/id-y.json']);
      // GitHub may need a moment before another client sees a new head (it is then simply picked up next time).
      let rb;
      for (let i = 0; i < 5; i++) { rb = await B.sync('push'); if (rb.pending.length) break; await new Promise((r) => setTimeout(r, 1500)); }
      assert.equal(rb.applied.length, 0);
      assert.deepEqual(rb.pending, ['chars/id-y.json']);
      assert.equal(rb.author, 'legion');
      await B.sync(); await C.sync();
      assert.deepEqual(B.names(), ['Xena', 'Yorick']);
    });

    await test('pushFilter holds unstable records in push mode', async () => {
      A.put('id-y', 'Yorick', { characterLevel: 3 });
      const r = await A.sync('push', { pushFilter: () => false });
      assert.equal(r.pushed.length, 0);
      const r2 = await A.sync('push');
      assert.equal(r2.pushed.length, 1);
      await B.sync(); await C.sync();
    });

    await test('same character edited on two devices -> both versions kept', async () => {
      A.put('id-x', 'Xena', { characterLevel: 5 });
      B.put('id-x', 'Xena', { characterLevel: 7 });
      await A.sync();
      const rb = await B.sync();
      assert.deepEqual(rb.copies, ['Xena']);
      assert.equal(JSON.parse(B.snap.saves['id-x']).characterLevel, 5, 'original id has the first uploader\'s version');
      const copyId = Object.keys(B.snap.saves).find((k) => k !== 'id-x' && k !== 'id-y');
      const copy = JSON.parse(B.snap.saves[copyId]);
      assert.equal(copy.characterLevel, 7); assert.equal(copy.webID, copyId);
      assert.match(copy.characterName, /^Xena \(9900 copy \d\d-\d\d \d\d:\d\d\)$/);
      assert.equal(JSON.parse(B.snap.saveIDs[copyId]).webID, copyId);
      await A.sync(); await C.sync();
      assert.equal(A.names().length, 3); assert.equal(C.names().length, 3);
    });

    await test('push mode never resolves a conflict (leaves it pending)', async () => {
      A.put('id-y', 'Yorick', { characterLevel: 9 });
      C.put('id-y', 'Yorick', { characterLevel: 10 });
      await A.sync('push');
      const rc = await C.sync('push');
      assert.deepEqual(rc.pending, ['chars/id-y.json']);
      assert.equal(JSON.parse(C.snap.saves['id-y']).characterLevel, 10, 'local untouched');
      const full = await C.sync();
      assert.deepEqual(full.copies, ['Yorick']);
      await A.sync(); await B.sync();
    });

    await test('single delete propagates as tombstone', async () => {
      const victim = Object.keys(A.snap.saves).find((k) => JSON.parse(A.snap.saves[k]).characterName.startsWith('Yorick (tablet copy'));
      A.del(victim);
      const r = await A.sync();
      assert.equal(r.pushed.length, 1);
      await B.sync(); await C.sync();
      assert.equal(B.snap.saves[victim], undefined); assert.equal(C.snap.saveIDs[victim], undefined);
      const again = await A.sync();
      assert.equal(again.pushed.length + again.applied.length, 0, 'tombstone is stable');
    });

    await test('cleared browser: mass deletion is not uploaded when refused', async () => {
      const before = B.names();
      for (const k of Object.keys(B.snap.saves)) B.del(k);
      let asked = null;
      const r = await B.sync('full', { confirmDeletes: async (names) => { asked = names; return false; } });
      assert.ok(asked && asked.length >= 3, 'asked about the missing characters');
      assert.deepEqual(B.names(), before, 'restored');
      assert.ok(r.restored.length >= 3);
      const ra = await A.sync();
      assert.equal(ra.applied.length, 0, 'nothing deleted elsewhere');
    });

    await test('push mode holds mass deletion without asking', async () => {
      const ids = Object.keys(C.snap.saves);
      for (const k of ids) C.del(k);
      const r = await C.sync('push');
      assert.ok(r.held.length >= 3);
      await A.sync();
      assert.ok(A.names().length >= 3);
      await C.sync('full', { confirmDeletes: async () => false });
    });

    await test('edit vs delete: the edit wins', async () => {
      A.put('id-z', 'Zed'); await A.sync(); await B.sync(); await C.sync();
      A.del('id-z'); await A.sync();
      B.put('id-z', 'Zed', { characterLevel: 4 }); const rb = await B.sync();
      assert.ok(rb.pushed.includes('chars/id-z.json'), 'edit re-uploaded over tombstone');
      await A.sync();
      assert.equal(JSON.parse(A.snap.saves['id-z']).characterLevel, 4);
    });

    await test('simultaneous uploads from two devices both land (retry)', async () => {
      A.put('id-a2', 'Alpha'); C.put('id-c2', 'Gamma');
      const [ra, rc] = await Promise.all([A.sync('push'), C.sync('push')]);
      assert.equal(ra.pushed.length, 1); assert.equal(rc.pushed.length, 1);
      await B.sync();
      assert.ok(B.names().includes('Alpha') && B.names().includes('Gamma'));
    });

    await test('file removed from repo by hand is put back, not deleted locally', async () => {
      const gh = core.makeGitHub(http, REPO, BRANCH);
      const head = await gh.getHead();
      const t = await http('POST', api('/git/trees'), { base_tree: head.tree, tree: [{ path: 'chars/id-a2.json', mode: '100644', type: 'blob', sha: null }] });
      const c = await http('POST', api('/git/commits'), { message: 'manual removal', tree: t.json.sha, parents: [head.commit] });
      await http('PATCH', api('/git/refs/heads/' + BRANCH), { sha: c.json.sha });
      const rb = await B.sync();
      assert.ok(B.names().includes('Alpha'));
      assert.ok(rb.pushed.includes('chars/id-a2.json'));
    });

    await test('presence: open, heartbeat, closed', async () => {
      const gh = core.makeGitHub(http, REPO, BRANCH);
      const l = await gh.presenceInit('test-legion');
      const t = await gh.presenceInit('test-tablet');
      await gh.setPresence(l, true); await gh.setPresence(l, true); await gh.setPresence(t, true);
      let list = await gh.getPresence();
      assert.ok(list.some((p) => p.device === 'test-legion' && !p.closed && p.at > 0));
      assert.ok(list.some((p) => p.device === 'test-tablet' && !p.closed));
      gh.presenceClosedNoWait(t);
      await new Promise((r) => setTimeout(r, 3000));
      list = await gh.getPresence();
      assert.ok(list.some((p) => p.device === 'test-tablet' && p.closed), 'tablet marked closed');
    });

    await test('restored backup: an older local copy does not overwrite the newer synced one', async () => {
      const synced = A.snap.saves['id-x'];
      const oldTs = JSON.parse(A.snap.saveIDs['id-x']).timestamp - 3600000;
      A.put('id-x', 'Xena', { characterLevel: 1, note: 'from backup' }, oldTs);
      const rp = await A.sync('push');
      assert.deepEqual(rp.pushed, [], 'push mode does not upload the older copy');
      assert.ok(rp.pending.includes('chars/id-x.json'), 'reported as pending');
      const rf = await A.sync();
      assert.deepEqual(rf.copies, ['Xena']);
      assert.equal(A.snap.saves['id-x'], synced, 'synced version back under the original id');
      const copyId = Object.keys(A.snap.saves).find((k) => JSON.parse(A.snap.saves[k]).note === 'from backup');
      assert.ok(copyId && copyId !== 'id-x', 'older copy kept under a new id');
      await B.sync(); await C.sync();
    });

    await test('restored backup: more than 2 deleted characters coming back need confirmation', async () => {
      const ids = ['id-u1', 'id-u2', 'id-u3'];
      for (const id of ids) A.put(id, 'Undead ' + id);
      await A.sync(); await B.sync(); await C.sync();
      const backup = JSON.parse(JSON.stringify(B.snap));
      for (const id of ids) { A.del(id); await A.sync(); }
      await B.sync();
      assert.ok(ids.every((id) => !B.snap.saves[id]), 'deleted on B');
      for (const s of Object.keys(backup)) B.snap[s] = backup[s];
      let asked = null;
      const r = await B.sync('full', { confirmRestores: async (names) => { asked = names; return false; } });
      assert.equal(asked && asked.length, 3);
      assert.ok(ids.every((id) => !B.snap.saves[id]), 'kept deleted');
      assert.ok(!r.pushed.some((p) => p.startsWith('chars/') && ids.some((id) => p.includes(id))), 'not brought back');
      assert.equal(r.pushed.filter((p) => p.startsWith('recovered/chars/')).length, 3, 'local versions archived first');
      const ra = await A.sync();
      assert.ok(ids.every((id) => !A.snap.saves[id]));
      void ra;
      await C.sync();
    });

    await test('cancelled startup sync never writes to the local database', async () => {
      A.put('id-x', 'Xena', { characterLevel: 11 }); await A.sync();
      const before = B.local.applyCalls;
      await assert.rejects(B.sync('full', { isCancelled: () => true }), (e) => e.cancelled === true);
      assert.equal(B.local.applyCalls, before);
      await B.sync(); await C.sync();
      assert.equal(JSON.parse(B.snap.saves['id-x']).characterLevel, 11);
    });

    await test('malformed and non-canonical files in the repo are skipped, not fatal', async () => {
      const gh = core.makeGitHub(http, REPO, BRANCH);
      const head = await gh.getHead();
      const t = await http('POST', api('/git/trees'), { base_tree: head.tree, tree: [
        { path: 'chars/bad-1.json', mode: '100644', type: 'blob', content: 'not json' },
        { path: 'chars/bad-2.json', mode: '100644', type: 'blob', content: '{"save":123,"meta":{"x":1}}' },
        { path: 'chars/my hero.json', mode: '100644', type: 'blob', content: '{"save":"{}","meta":"{}"}' },
      ] });
      const c = await http('POST', api('/git/commits'), { message: 'hand edit', tree: t.json.sha, parents: [head.commit] });
      await http('PATCH', api('/git/refs/heads/' + BRANCH), { sha: c.json.sha });
      const r = await B.sync();
      assert.deepEqual(r.skipped.sort(), ['chars/bad-1.json', 'chars/bad-2.json']);
      const rp = await B.sync('push');
      assert.deepEqual(rp.pending, [], 'known-bad files are not reported as newer data');
      const again = await B.sync();
      assert.deepEqual(again.skipped, [], 'not retried every sync');
      assert.ok(!B.snap.saves['bad-1'] && !B.snap.saves['my hero']);
      assert.equal(core.parsePath('chars/my hero.json'), null);
      assert.equal(core.parsePath('chars/A%2fB.json'), null);
      assert.deepEqual(core.parsePath('chars/A%2FB.json'), { kind: 'chars', id: 'A/B' });
    });

    await test('custom content syncs and is reported', async () => {
      A.snap.customFiles['cust-1'] = JSON.stringify({ name: 'Homebrew pack' });
      await A.sync();
      const r = await C.sync();
      assert.ok(r.customChanged);
      assert.equal(C.snap.customFiles['cust-1'], A.snap.customFiles['cust-1']);
    });

    await test('ref polling uses ETag (304) and never a stale cache', async () => {
      const gh = core.makeGitHub(http, REPO, BRANCH);
      const before = status304;
      const h1 = await gh.getHead(); const h2 = await gh.getHead();
      assert.equal(h1.commit, h2.commit);
      assert.equal(status304, before + 1, 'second poll answered 304');
      A.put('id-y', 'Yorick', { characterLevel: 12 }); await A.sync();
      const h3 = await gh.getHead();
      assert.notEqual(h3.commit, h2.commit, 'sees the new head right away');
    });

    await test('rate limit (429 + Retry-After) pauses with a retry time', async () => {
      const fake = async () => ({ status: 429, json: { message: 'secondary rate limit' }, headers: { 'retry-after': '120' } });
      const gh = core.makeGitHub(fake, REPO, BRANCH);
      await assert.rejects(gh.getHead(), (e) => e.rateLimited && e.retryAt > Date.now() + 100000 && e.retryAt < Date.now() + 130000);
    });

    await test('bad repo names and devices are refused', async () => {
      assert.throws(() => core.makeGitHub(http, '../x', BRANCH));
      assert.throws(() => core.makeGitHub(http, 'owner/..', BRANCH));
      assert.ok(core.validRepo('DorEydan/pathbuilder-characters'));
      assert.ok(!core.validDevice('Legion PC') && core.validDevice('legion'));
    });

    await test('2 synced characters, browser cleared, 1 new character: deletion needs confirmation', async () => {
      const b2 = BRANCH + '-small';
      const head = await core.makeGitHub(http, REPO, 'main').getHead();
      await http('POST', api('/git/refs'), { ref: 'refs/heads/' + b2, sha: head.commit });
      try {
        const P = makeDevice('pc', b2), Q = makeDevice('tab', b2);
        P.put('s-1', 'One'); P.put('s-2', 'Two'); await P.sync(); await Q.sync();
        Q.del('s-1'); Q.del('s-2'); Q.put('s-3', 'Fresh');
        const rp = await Q.sync('push');
        assert.equal(rp.held.length, 2, 'push mode holds them');
        let asked = false;
        await Q.sync('full', { confirmDeletes: async () => { asked = true; return false; } });
        assert.ok(asked, 'full mode asks');
        assert.deepEqual(Q.names(), ['Fresh', 'One', 'Two']);
        await P.sync();
        assert.deepEqual(P.names(), ['Fresh', 'One', 'Two']);
        P.del('s-3'); const one = await P.sync();
        assert.equal(one.pushed.length, 1, 'deleting 1 of 3 needs no confirmation');
      } finally { await http('DELETE', api('/git/refs/heads/' + b2)); }
    });

    await test('Pathbuilder saving during a startup sync is never overwritten (conditional write + retry)', async () => {
      A.put('id-x', 'Xena', { characterLevel: 20 }); await A.sync();
      B.local.beforeApply = () => B.put('id-x', 'Xena', { characterLevel: 99 });
      const r = await B.sync();
      assert.ok(B.logs.some((l) => /saved during the sync/.test(l)), 'retried');
      assert.deepEqual(r.copies, ['Xena'], 'reported after the retry');
      const levels = Object.values(B.snap.saves).map((s) => JSON.parse(s)).filter((s) => s.characterName.startsWith('Xena')).map((s) => s.characterLevel);
      assert.ok(levels.includes(99) && levels.includes(20), 'both versions kept: ' + levels);
      await A.sync(); await C.sync();
    });

    await test('conflicting portrait: synced one kept, this device\'s bytes archived in the repo', async () => {
      A.snap.portraits['p-1'] = 'AAAA-from-legion'; B.snap.portraits['p-1'] = 'BBBB-from-9900';
      await A.sync(); await B.sync();
      assert.equal(B.snap.portraits['p-1'], 'AAAA-from-legion');
      const gh = core.makeGitHub(http, REPO, BRANCH);
      const tree = await gh.getTree((await gh.getHead()).tree);
      const arch = [...tree.keys()].find((p) => p.startsWith('recovered/portraits/p-1.txt.9900-'));
      assert.ok(arch, 'archived');
      assert.equal(await gh.getBlob(tree.get(arch)), 'BBBB-from-9900');
      await C.sync();
    });

    await test('half-saved characters are neither uploaded nor treated as deleted', async () => {
      A.snap.saves['id-half'] = JSON.stringify({ webID: 'id-half', characterName: 'Half' }); // first save step only
      const r1 = await A.sync('push');
      assert.ok(!r1.pushed.includes('chars/id-half.json'));
      delete A.snap.saves['id-y']; // a delete in progress: saves gone, saveIDs still there
      const r2 = await A.sync();
      assert.ok(!r2.pushed.includes('chars/id-y.json'), 'no tombstone for a half-deleted character');
      A.snap.saveIDs['id-half'] = JSON.stringify({ characterName: 'Half', timestamp: (clock = Math.max(Date.now(), clock + 1)), webID: 'id-half' }); // second step
      const r3 = await A.sync();
      assert.ok(r3.pushed.includes('chars/id-half.json'), 'uploaded once complete');
      A.del('id-y'); await A.sync(); await B.sync(); await C.sync();
    });

    await test('deleting the only portrait/folder needs confirmation (not just characters)', async () => {
      delete C.snap.portraits['p-1'];
      const rp = await C.sync('push');
      assert.ok(rp.held.includes('portraits/p-1.txt'));
      let asked = null;
      await C.sync('full', { confirmDeletes: async (n) => { asked = n; return false; } });
      assert.ok(asked && asked.some((s) => /portrait/.test(s)));
      assert.ok(C.snap.portraits['p-1'], 'restored');
    });

    await test('character in a folder deleted elsewhere moves to the Main Folder instead of vanishing', async () => {
      A.snap.folders['f-2'] = JSON.stringify({ uuid: 'f-2', name: 'Doomed' });
      A.snap.folders['f-3'] = JSON.stringify({ uuid: 'f-3', name: 'Keep' });
      A.snap.folders['f-4'] = JSON.stringify({ uuid: 'f-4', name: 'Keep too' });
      await A.sync(); await B.sync(); await C.sync();
      const meta = JSON.stringify({ characterName: 'Foldered', timestamp: (clock = Math.max(Date.now(), clock + 1)), webID: 'id-fold', folderID: 'f-2' });
      B.snap.saves['id-fold'] = JSON.stringify({ webID: 'id-fold', characterName: 'Foldered', folderID: 'f-2' }); B.snap.saveIDs['id-fold'] = meta;
      delete A.snap.folders['f-2']; await A.sync();
      await B.sync();
      assert.equal(B.snap.folders['f-2'], undefined, 'folder deletion applied');
      assert.equal(JSON.parse(B.snap.saveIDs['id-fold']).folderID, null, 'moved to Main Folder');
      assert.equal(JSON.parse(B.snap.saves['id-fold']).folderID, null, 'character record moved too (Pathbuilder rebuilds the list entry from it)');
      await B.sync(); await A.sync(); await C.sync();
      assert.equal(JSON.parse(A.snap.saveIDs['id-fold']).folderID, null);
    });

    await test('no sync history + character deleted elsewhere: asks before bringing it back', async () => {
      const D = makeDevice('newpc');
      D.put('id-u1', 'Undead id-u1');
      let asked = null;
      await D.sync('full', { confirmRestores: async (n) => { asked = n; return false; } });
      assert.deepEqual(asked, ['Undead id-u1']);
      assert.equal(D.snap.saves['id-u1'], undefined, 'kept deleted');
      const gh = core.makeGitHub(http, REPO, BRANCH);
      const tree = await gh.getTree((await gh.getHead()).tree);
      const arch = [...tree.keys()].find((p) => p.startsWith('recovered/chars/id-u1.json.newpc-'));
      assert.ok(arch, 'the local version was archived in the repo before being deleted');
      assert.equal(core.charName(await gh.getBlob(tree.get(arch))), 'Undead id-u1');
    });

    await test('a BOM-prefixed text file round-trips without looking changed', async () => {
      const gh = core.makeGitHub(http, REPO, BRANCH);
      const head = await gh.getHead();
      const content = '﻿{"pack":"bom"}';
      const t = await http('POST', api('/git/trees'), { base_tree: head.tree, tree: [{ path: 'custom/bom-1.txt', mode: '100644', type: 'blob', content }] });
      const c = await http('POST', api('/git/commits'), { message: 'bom', tree: t.json.sha, parents: [head.commit] });
      await http('PATCH', api('/git/refs/heads/' + BRANCH), { sha: c.json.sha });
      const r = await C.sync();
      assert.ok(r.applied.includes('custom/bom-1.txt'), 'applied, not skipped: ' + JSON.stringify(r.skipped));
      assert.equal(C.snap.customFiles['bom-1'], content);
      const again = await C.sync();
      assert.equal(again.pushed.length, 0, 'not re-uploaded');
      await A.sync(); await B.sync();
    });

    await test('a lagging GitHub answer (older head than already seen) is never synced against', async () => {
      const gh = core.makeGitHub(http, REPO, BRANCH);
      const cur = await gh.getHead();
      const parent = (await http('GET', api('/git/commits/' + cur.commit))).json.parents[0].sha;
      const oldTree = (await http('GET', api('/git/commits/' + parent))).json.tree.sha;
      const lagging = Object.assign({}, gh, { getHead: async () => ({ commit: parent, tree: oldTree, message: '' }) });
      await A.sync(); // A has now seen the current head
      const before = JSON.stringify(A.snap);
      await assert.rejects(core.syncOnce(A.deps({ gh: lagging }), 'full'), (e) => e.staleRead === true);
      assert.equal(JSON.stringify(A.snap), before, 'nothing applied');
    });

    await test('device clocks that disagree do not turn normal edits into "restored backups"', async () => {
      A.put('id-skew', 'Skewed', {}, Date.now() + 10 * 60000); // A's clock is 10 minutes ahead
      await A.sync(); await B.sync();
      B.put('id-skew', 'Skewed', { characterLevel: 2 }, Date.now()); // B edits with its own (correct) clock
      const r = await B.sync('push');
      assert.ok(r.pushed.includes('chars/id-skew.json'), 'uploaded, not held: ' + JSON.stringify(r.pending));
      await A.sync(); await C.sync();
      assert.equal(JSON.parse(A.snap.saves['id-skew']).characterLevel, 2);
    });

    await test('a Pathbuilder without a custom-content store never deletes custom content elsewhere', async () => {
      const E = makeDevice('oldpb');
      delete E.snap.customFiles; delete E.snap.customBGs;
      await E.sync();
      const r = await E.sync();
      assert.ok(!r.pushed.some((p) => p.startsWith('custom')), 'no custom tombstones: ' + r.pushed);
      const rc = await C.sync();
      assert.ok(C.snap.customFiles['cust-1'], 'still there');
      void rc;
    });

    await test('all devices end identical', async () => {
      await A.sync(); await B.sync(); await C.sync(); await A.sync();
      assert.deepEqual(A.snap, B.snap); assert.deepEqual(B.snap, C.snap);
    });
  } finally {
    await http('DELETE', api('/git/refs/heads/' + BRANCH));
    for (const d of ['test-legion', 'test-tablet']) await http('DELETE', api('/git/refs/heads/presence/' + d));
  }
  for (const r of results) console.log(r[0] + '  ' + r[1] + (r[2] ? '\n' + r[2] : ''));
  console.log('API calls: ' + calls);
  process.exit(results.some((r) => r[0] === 'FAIL') ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
