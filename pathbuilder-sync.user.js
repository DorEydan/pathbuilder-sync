// ==UserScript==
// @name         Pathbuilder Sync
// @namespace    https://github.com/DorEydan/pathbuilder-sync
// @version      0.2.0
// @description  Sync Pathbuilder 2e Web's locally saved characters between devices through a private GitHub repo.
// @match        https://pathbuilder2e.com/app.html*
// @run-at       document-start
// @inject-into  content
// @sandbox      DOM
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      api.github.com
// @downloadURL  https://raw.githubusercontent.com/DorEydan/pathbuilder-sync/main/pathbuilder-sync.user.js
// @updateURL    https://raw.githubusercontent.com/DorEydan/pathbuilder-sync/main/pathbuilder-sync.user.js
// ==/UserScript==

/*
 * How it works (short):
 *  - Pathbuilder keeps local characters in IndexedDB "pathbuilder2e_db": stores saves + saveIDs (one character),
 *    portraits, folders, customFiles, customBGs. Every value is a string keyed by an id.
 *  - Each record becomes one file in the GitHub repo: chars/<id>.json ({save, meta}), portraits/<id>.txt,
 *    folders/<id>.json, custom/<id>.txt, custombg/<id>.txt.
 *  - Per device we remember the git blob sha of every file at the last sync ("base", in this browser's
 *    localStorage, so clearing site data resets it together with the characters). Local vs remote vs base tells
 *    who changed what. Both changed, or the local copy is OLDER than the synced one (a restored backup) -> the local
 *    version is kept as a renamed copy; nothing is overwritten.
 *  - Deletions travel as tombstone files, never as file removals. Bulk deletions and bulk "un-deletions" need a
 *    confirmation.
 *  - Remote changes are written into the local database only at page start, behind a full-screen gate, before the
 *    user could open a character. Afterwards the script only uploads, and offers "Reload" when another device saved.
 */

(function () {
  'use strict';

  // ---------------------------------------------------------------- core (no browser APIs, testable in Node)

  const TOMB = '{"deleted":true}';
  const KINDS = {
    chars: { ext: '.json' },
    portraits: { ext: '.txt', store: 'portraits' },
    folders: { ext: '.json', store: 'folders' },
    custom: { ext: '.txt', store: 'customFiles' },
    custombg: { ext: '.txt', store: 'customBGs' },
  };
  const REQUIRED_STORES = ['saves', 'saveIDs', 'portraits', 'folders'];
  const OPTIONAL_STORES = ['customFiles', 'customBGs'];
  const MAX_UNCONFIRMED = 2; // more deletions / un-deletions than this in one pass need a confirmation

  const enc = (id) => encodeURIComponent(id).replace(/[!'()*~]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

  function pathOf(kind, id) { return kind + '/' + enc(id) + KINDS[kind].ext; }

  /** Only canonical paths written by pathOf are accepted, so one id always maps to exactly one path. */
  function parsePath(p) {
    const m = /^(chars|portraits|folders|custom|custombg)\/([^/]+)\.(json|txt)$/.exec(p);
    if (!m || KINDS[m[1]].ext !== '.' + m[3]) return null;
    let id;
    try { id = decodeURIComponent(m[2]); } catch (e) { return null; }
    return pathOf(m[1], id) === p ? { kind: m[1], id } : null;
  }

  function validRepo(repo) { return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/.test(repo || ''); }
  function validDevice(d) { return /^[a-z0-9](?:[a-z0-9-]{0,29})$/.test(d || ''); }

  /**
   * Local snapshot {saves:{id:str}, saveIDs:{..}, portraits:{..}, ...} -> Map(path -> file content).
   * map.halves: paths of characters that have only one of their two records (Pathbuilder writes a character in two
   * steps; one missing means a save or delete is in progress or was interrupted). Those are neither uploaded nor
   * treated as deleted.
   */
  function filesFromSnapshot(snap, warn) {
    const out = new Map();
    out.halves = new Set();
    const str = (v) => (typeof v === 'string' ? v : null);
    const ids = new Set([...Object.keys(snap.saves || {}), ...Object.keys(snap.saveIDs || {})]);
    for (const id of ids) {
      const save = str((snap.saves || {})[id]);
      const meta = str((snap.saveIDs || {})[id]);
      if (save === null || meta === null) {
        out.halves.add(pathOf('chars', id));
        if (save === null && meta === null) warn && warn('skipped character ' + id + ': unexpected value type');
        continue;
      }
      out.set(pathOf('chars', id), JSON.stringify({ save, meta }));
    }
    for (const kind of ['portraits', 'folders', 'custom', 'custombg']) {
      for (const [id, v] of Object.entries(snap[KINDS[kind].store] || {})) {
        if (typeof v !== 'string') { warn && warn('skipped ' + kind + ' ' + id + ': not a string'); continue; }
        out.set(pathOf(kind, id), v);
      }
    }
    return out;
  }

  class BadFile extends Error { constructor(p, why) { super('ignored ' + p + ': ' + why); this.badFile = true; } }

  /** File content -> IndexedDB operations [{store, key, value|null}] (null = delete). Throws BadFile on bad input. */
  function opsForFile(path, content) {
    const pp = parsePath(path);
    if (!pp) throw new BadFile(path, 'unexpected file name');
    if (typeof content !== 'string') throw new BadFile(path, 'not text');
    const del = content === TOMB;
    if (pp.kind === 'chars') {
      if (del) return [{ store: 'saves', key: pp.id, value: null }, { store: 'saveIDs', key: pp.id, value: null }];
      let o;
      try { o = JSON.parse(content); } catch (e) { throw new BadFile(path, 'not valid JSON'); }
      if (!o || typeof o !== 'object' || typeof o.save !== 'string' || typeof o.meta !== 'string') throw new BadFile(path, 'not a character record');
      for (const part of ['save', 'meta']) {
        let inner;
        try { inner = JSON.parse(o[part]); } catch (e) { throw new BadFile(path, part + ' is not valid JSON'); }
        if (!inner || typeof inner !== 'object') throw new BadFile(path, part + ' is not an object');
        if (inner.webID !== undefined && inner.webID !== pp.id) throw new BadFile(path, part + ' belongs to another character id');
      }
      return [{ store: 'saves', key: pp.id, value: o.save }, { store: 'saveIDs', key: pp.id, value: o.meta }];
    }
    return [{ store: KINDS[pp.kind].store, key: pp.id, value: del ? null : content }];
  }

  async function sha1Hex(bytes) {
    const buf = await crypto.subtle.digest('SHA-1', bytes);
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  /** Git blob sha of a UTF-8 string, identical to what GitHub reports for the same file. */
  async function gitBlobSha(content) {
    const body = new TextEncoder().encode(content);
    const head = new TextEncoder().encode('blob ' + body.length + '\0');
    const all = new Uint8Array(head.length + body.length);
    all.set(head, 0); all.set(body, head.length);
    return sha1Hex(all);
  }

  /** Map(path -> content) -> Map(path -> sha). cache: Map(path -> {content, sha}) to skip unchanged records. */
  async function shasOf(files, cache) {
    const out = new Map();
    for (const [p, c] of files) {
      const hit = cache && cache.get(p);
      if (hit && hit.content === c) { out.set(p, hit.sha); continue; }
      const sha = await gitBlobSha(c);
      if (cache) cache.set(p, { content: c, sha });
      out.set(p, sha);
    }
    if (cache) for (const p of [...cache.keys()]) if (!files.has(p)) cache.delete(p);
    return out;
  }

  function newUuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }

  function parseRecord(content) {
    try {
      const o = JSON.parse(content);
      return { save: o.save ? JSON.parse(o.save) : null, meta: o.meta ? JSON.parse(o.meta) : null };
    } catch (e) { return { save: null, meta: null }; }
  }

  function charName(content) {
    const r = parseRecord(content);
    return (r.meta && r.meta.characterName) || (r.save && r.save.characterName) || 'Unknown Adventurer';
  }

  function timestampOf(content) {
    const r = parseRecord(content);
    const t = r.meta && r.meta.timestamp;
    return typeof t === 'number' && isFinite(t) ? t : null;
  }

  /** Make a renamed copy of a character file under a new id. Returns {id, path, content, name}. */
  function conflictCopy(content, device, when) {
    const o = JSON.parse(content);
    const id = newUuid();
    const p2 = (n) => String(n).padStart(2, '0');
    const stamp = p2(when.getMonth() + 1) + '-' + p2(when.getDate()) + ' ' + p2(when.getHours()) + ':' + p2(when.getMinutes());
    const save = o.save ? JSON.parse(o.save) : {};
    const meta = o.meta ? JSON.parse(o.meta) : {};
    const name = save.characterName || meta.characterName || 'Unknown Adventurer';
    const newName = name + ' (' + device + ' copy ' + stamp + ')';
    save.webID = id; save.characterName = newName;
    meta.webID = id; meta.characterName = newName;
    const copy = JSON.stringify({ save: o.save ? JSON.stringify(save) : null, meta: JSON.stringify(meta) });
    return { id, path: pathOf('chars', id), content: copy, name, newName };
  }

  class RefMoved extends Error { constructor() { super('remote changed during upload'); this.refMoved = true; } }
  class LocalChanged extends Error { constructor() { super('Pathbuilder saved during the sync'); this.localChanged = true; } }
  class StaleRead extends Error { constructor() { super('GitHub returned an older state than already seen'); this.staleRead = true; } }
  class Cancelled extends Error { constructor() { super('sync cancelled'); this.cancelled = true; } }

  const MAIN_FOLDER_ID = 'X2389aJ659'; // Pathbuilder's built-in "Main Folder" (not stored in the folders store)

  /**
   * One sync pass.
   *  mode 'full': apply remote changes locally, resolve conflicts, upload local changes (page start only).
   *  mode 'push': only upload local changes whose remote side is unchanged; report the rest as pending.
   * deps: { gh, local, state:{get,set}, device, now(), log(msg), confirmDeletes(names)->Promise<bool>,
   *         confirmRestores(names)->Promise<bool>, pushFilter(path, sha)->bool, isCancelled()->bool, shaCache }
   * acc: outcomes of local writes that already happened in an earlier attempt of the same sync (kept across retries).
   */
  async function syncOnce(deps, mode, acc) {
    const { gh, local, state, device } = deps;
    const say = (m) => deps.log && deps.log(m);
    const checkCancel = () => { if (deps.isCancelled && deps.isCancelled()) throw new Cancelled(); };
    const now = deps.now ? deps.now() : new Date();
    const st = (await state.get()) || {};
    const base = Object.assign({}, st.base || {});
    const bad = Object.assign({}, st.bad || {}); // path -> blob sha of a repo file that could not be used
    let knownHead = st.head || null;
    // path -> when THIS device last synced the record, on this device's clock (compared with timestamps this
    // device's Pathbuilder writes, so clock differences between devices do not matter).
    const syncedAt = Object.assign({}, st.syncedAt || {});
    const clock = () => (deps.clock ? deps.clock() : Date.now());
    const snapshotState = () => {
      for (const p of Object.keys(syncedAt)) if (!(p in base)) delete syncedAt[p];
      return JSON.stringify([base, bad, knownHead, syncedAt]);
    };
    const stateBefore = JSON.stringify([base, bad, knownHead, st.syncedAt || {}]);
    const saveState = async () => { if (snapshotState() !== stateBefore) await state.set(Object.assign({}, st, { base, bad, head: knownHead, syncedAt })); };
    const result = { applied: [], pushed: [], copies: [], pending: [], held: [], restored: [], undeleted: [], skipped: [], lost: [], waiting: 0, customChanged: false, head: null, author: null };

    const snap = await local.read();
    const localFiles = filesFromSnapshot(snap, say);
    const halves = localFiles.halves;
    const localSha = await shasOf(localFiles, deps.shaCache);

    const head = await gh.getHead();
    if (!head) throw new Error('the sync branch does not exist in the repo');
    // GitHub can briefly serve an older branch head right after a write. Never sync against a head older than one
    // this device has already seen: that would look like other devices "changed" things back to old versions.
    if (st.head && st.head !== head.commit) {
      const rel = await gh.compare(st.head, head.commit);
      if (rel === 'behind') throw new StaleRead();
      if (rel === 'diverged') throw new Error('the repo history was rewritten (force-push?); not syncing until it is checked');
    }
    // Kinds this Pathbuilder has no database store for are left out entirely (never "deleted" because of that).
    const missingKinds = new Set(Object.keys(KINDS).filter((k) => KINDS[k].store && snap[KINDS[k].store] === undefined));
    const remote = new Map();
    for (const [p, sha] of await gh.getTree(head.tree)) {
      const pp = parsePath(p);
      if (!pp || missingKinds.has(pp.kind)) continue;
      if (bad[p] === sha) continue; // known unusable: treat as absent (a local copy, if any, replaces it)
      remote.set(p, sha);
    }
    for (const p of Object.keys(base)) { const pp = parsePath(p); if (pp && missingKinds.has(pp.kind)) delete base[p]; }
    for (const p of Object.keys(bad)) if (remote.has(p)) delete bad[p];
    knownHead = head.commit;
    result.head = head.commit;
    result.author = head.message ? (/^pbsync ([^:]+):/.exec(head.message) || [])[1] || null : null;

    const tombSha = await gitBlobSha(TOMB);
    const kindOf = (p) => p.slice(0, p.indexOf('/'));
    const liveInBase = (kind) => Object.keys(base).filter((p) => kindOf(p) === kind && base[p] !== tombSha).length;
    const baseChars = liveInBase('chars');
    if (baseChars > 0 && ![...remote.keys()].some((p) => p.startsWith('chars/'))) {
      throw new Error('the repo has no character files although this device synced some before; not syncing (check the repo)');
    }
    const blobText = async (sha) => { try { return await gh.getBlob(sha); } catch (e) { if (e.badFile) return null; throw e; } };
    const nameOfBlob = async (sha) => { const c = await blobText(sha); return c === null ? '?' : charName(c); };

    const paths = new Set([...localSha.keys(), ...remote.keys(), ...Object.keys(base)]);
    const toApply = [];        // {path, sha}  remote -> local
    const toPush = new Map();  // path -> content
    const archives = new Map(); // recovered/... path -> content; uploaded before any local overwrite
    const localDeletes = [];   // deleted here, remote unchanged
    const undeletes = [];      // deleted everywhere, but present again here (e.g. a restored backup)
    const conflicts = [];
    const remoteChanged = (p) => { if (mode === 'full') toApply.push({ path: p, sha: remote.get(p) }); else result.pending.push(p); };
    const wantPush = (p, L) => {
      if (mode === 'full' || !deps.pushFilter || deps.pushFilter(p, L)) return true;
      result.waiting++;
      return false;
    };

    for (const p of paths) {
      if (halves.has(p)) continue; // Pathbuilder is between its two save steps (or crashed there): leave it alone
      const L = localSha.get(p) || null;
      const R = remote.get(p) || null;
      const B = base[p] || null;
      if (L === R) { if (L) base[p] = L; else delete base[p]; continue; }
      if (L === null && R === tombSha) { base[p] = R; continue; }
      if (R === null) {
        // Not in the repo. A vanished file is never a deletion.
        if (!L) { say(p + ' is missing here and in the repo; its last synced version is in the repo history'); result.lost.push(p); delete base[p]; continue; }
        if (!wantPush(p, L)) continue;
        if (p.startsWith('chars/') && B === tombSha) { undeletes.push(p); continue; } // the tombstone vanished: still deleted
        toPush.set(p, localFiles.get(p));                                              // new, or put back
        continue;
      }
      if (L === B) { remoteChanged(p); continue; }        // only the remote side changed
      if (R === B) {                                       // only the local side changed
        if (L === null) { localDeletes.push(p); continue; }
        if (!wantPush(p, L)) continue;
        if (p.startsWith('chars/') && B === tombSha) { undeletes.push(p); continue; }
        if (p.startsWith('chars/')) {
          // An old copy came back (restored backup) if this record is older than the synced version's own timestamp
          // AND older than when this device last synced it (this device's clock, the same one Pathbuilder stamps its
          // saves with here). Both: edits that keep the timestamp (folder moves) and clock differences between devices
          // must not count.
          const lt = timestampOf(localFiles.get(p));
          let older = false;
          if (lt !== null) {
            const old = await blobText(B);
            const bt = old === null ? null : timestampOf(old);
            older = bt !== null && lt < bt && (!syncedAt[p] || lt < syncedAt[p] - 2000);
          }
          if (older) {
            say('"' + charName(localFiles.get(p)) + '" here is older than the synced version (restored backup?)');
            if (mode === 'full') conflicts.push(p); else result.pending.push(p);
            continue;
          }
        }
        toPush.set(p, localFiles.get(p));
        continue;
      }
      // Both sides differ from the base.
      if (p.startsWith('chars/') && L !== null && R === tombSha && B === null) {
        // No sync history here for a character that was deleted elsewhere (e.g. script reinstalled): ask.
        if (wantPush(p, L)) undeletes.push(p);
        continue;
      }
      if (mode === 'full') conflicts.push(p); else result.pending.push(p);
    }

    // Deletions made on this device. Few, and not most of what was synced: upload. Otherwise ask (or hold).
    if (localDeletes.length) {
      const localChars = [...localSha.keys()].filter((p) => p.startsWith('chars/')).length;
      const byKind = {};
      for (const p of localDeletes) (byKind[kindOf(p)] = byKind[kindOf(p)] || []).push(p);
      let ok = localChars > 0 || !byKind.chars;
      for (const [kind, list] of Object.entries(byKind)) if (list.length > MAX_UNCONFIRMED || list.length * 2 >= liveInBase(kind)) ok = false;
      if (!ok && mode === 'full' && deps.confirmDeletes) {
        const names = [];
        for (const p of byKind.chars || []) names.push(await nameOfBlob(remote.get(p)));
        const others = localDeletes.length - (byKind.chars || []).length;
        if (others) names.push(others + ' portrait(s) / folder(s) / custom item(s)');
        checkCancel();
        ok = await deps.confirmDeletes(names);
        checkCancel();
      }
      if (ok) {
        for (const p of localDeletes) toPush.set(p, TOMB);
      } else if (mode === 'full') {
        for (const p of localDeletes) { toApply.push({ path: p, sha: remote.get(p) }); result.restored.push(p); }
      } else {
        result.held.push(...localDeletes);
      }
    }

    // Characters deleted elsewhere that exist here again: always asked about (or held until a reload asks).
    if (undeletes.length) {
      let ok = false;
      if (mode === 'full') {
        if (deps.confirmRestores) {
          checkCancel();
          ok = await deps.confirmRestores(undeletes.map((p) => charName(localFiles.get(p))));
          checkCancel();
        } else ok = undeletes.length <= MAX_UNCONFIRMED;
      }
      if (ok) {
        for (const p of undeletes) { toPush.set(p, localFiles.get(p)); result.undeleted.push(p); }
      } else if (mode === 'full') {
        for (const p of undeletes) {
          // This local version may exist nowhere else: keep it in the repo before deleting it here.
          archives.set('recovered/' + p + '.' + device + '-' + now.getTime(), localFiles.get(p));
          toApply.push({ path: p, sha: tombSha });
        }
      } else {
        result.held.push(...undeletes);
      }
    }

    // Both sides changed (full mode only). The losing local version is always kept somewhere.
    const extraLocalOps = [];
    const copiesMade = [];
    for (const p of conflicts) {
      const L = localSha.get(p) || null;
      const R = remote.get(p);
      if (L === null) { toApply.push({ path: p, sha: R }); continue; }           // deleted here, edited there: keep theirs
      if (R === tombSha) { toPush.set(p, localFiles.get(p)); continue; }          // deleted there, edited here: keep ours
      if (p.startsWith('chars/')) {
        const copy = conflictCopy(localFiles.get(p), device, now);
        extraLocalOps.push(...opsForFile(copy.path, copy.content).map((o) => Object.assign(o, { expect: undefined })));
        toPush.set(copy.path, copy.content);
        copiesMade.push(copy.name);
        say('"' + copy.name + '": kept the synced version, saved this device\'s version as "' + copy.newName + '"');
      } else {
        // Portraits, folders, custom content: keep the synced version in place, archive this device's bytes in the repo.
        const arch = 'recovered/' + p + '.' + device + '-' + now.getTime();
        archives.set(arch, localFiles.get(p));
        say('conflict on ' + p + ': kept the synced version; this device\'s version is saved in the repo as ' + arch);
      }
      toApply.push({ path: p, sha: R });
    }

    // Archived versions are uploaded BEFORE anything is overwritten or deleted here.
    let parent = { sha: head.commit, tree: head.tree };
    if (archives.size) {
      const files = [...archives].map(([path, content]) => ({ path, content }));
      parent = await gh.commit(parent.sha, parent.tree, files, 'pbsync ' + device + ': keep this device\'s versions before replacing them');
      knownHead = parent.sha;
      result.pushed.push(...archives.keys());
    }

    // Remote -> local, in one transaction that only commits if Pathbuilder did not save meanwhile.
    if (toApply.length || extraLocalOps.length) {
      const ops = [];
      const done = [];
      const expectOf = (store, key) => (snap[store] || {})[key];
      for (const a of toApply) {
        try {
          const content = a.sha === tombSha ? TOMB : await gh.getBlob(a.sha);
          if (a.sha !== tombSha && await gitBlobSha(content) !== a.sha) throw new BadFile(a.path, 'content does not match its hash');
          const fileOps = opsForFile(a.path, content);
          for (const o of fileOps) o.expect = expectOf(o.store, o.key);
          ops.push(...fileOps);
          done.push(a);
        } catch (e) {
          if (!e.badFile) throw e;
          say(e.message); result.skipped.push(a.path);
          bad[a.path] = a.sha;
        }
      }
      ops.push(...extraLocalOps);
      ops.push(...folderFixOps(snap, ops, say));
      checkCancel();
      if (ops.length) await local.apply(ops); // throws LocalChanged if any touched record changed since the read
      const t = clock();
      for (const a of done) {
        base[a.path] = a.sha; syncedAt[a.path] = t; result.applied.push(a.path);
        if (/^custom(bg)?\//.test(a.path)) result.customChanged = true;
      }
      if (acc) {
        acc.copies.push(...copiesMade); acc.restored.push(...result.restored); acc.applied.push(...result.applied);
        acc.skipped.push(...result.skipped); if (result.customChanged) acc.customChanged = true;
      }
      await saveState();
    }

    // Local -> remote, one commit.
    if (toPush.size) {
      const files = [...toPush].map(([path, content]) => ({ path, content }));
      const names = files.filter((f) => f.path.startsWith('chars/') && f.content !== TOMB).map((f) => charName(f.content));
      const dels = files.filter((f) => f.content === TOMB).length;
      let msg = 'pbsync ' + device + ': ' + (names.length ? 'update ' + names.join(', ') : 'update');
      if (dels) msg += '; delete ' + dels;
      const commit = await gh.commit(parent.sha, parent.tree, files, msg); // throws RefMoved if someone pushed meanwhile
      const t = clock();
      for (const f of files) {
        if (parsePath(f.path)) { base[f.path] = await gitBlobSha(f.content); syncedAt[f.path] = t; }
        result.pushed.push(f.path);
      }
      result.head = commit.sha;
      knownHead = commit.sha;
    }
    await saveState();
    if (acc) {
      result.copies = acc.copies.slice(); result.restored = [...new Set(acc.restored)];
      result.applied = [...new Set(acc.applied)]; result.skipped = [...new Set(acc.skipped)];
      result.customChanged = result.customChanged || acc.customChanged;
    } else result.copies = copiesMade;
    return result;
  }

  /**
   * Characters whose folder no longer exists after the planned writes would vanish from Pathbuilder's Load list
   * (it lists a folder's characters by exact folder id). Move them to the Main Folder instead.
   */
  function folderFixOps(snap, ops, say) {
    const folders = new Set(Object.keys(snap.folders || {}));
    const final = { saves: Object.assign({}, snap.saves || {}), saveIDs: Object.assign({}, snap.saveIDs || {}) };
    for (const o of ops) {
      if (o.store === 'folders') { if (o.value === null || o.value === undefined) folders.delete(o.key); else folders.add(o.key); }
      if (final[o.store]) { if (o.value === null || o.value === undefined) delete final[o.store][o.key]; else final[o.store][o.key] = o.value; }
    }
    const missing = (f) => f && f !== MAIN_FOLDER_ID && !folders.has(f);
    const fixes = [];
    // Fix both records: Pathbuilder rebuilds the list entry (saveIDs) from the character (saves) on every save.
    const setValue = (store, id, value) => {
      const existing = ops.find((o) => o.store === store && o.key === id);
      if (existing) existing.value = value;
      else fixes.push({ store, key: id, value, expect: (snap[store] || {})[id] });
    };
    for (const id of new Set([...Object.keys(final.saves), ...Object.keys(final.saveIDs)])) {
      let name = id, moved = false;
      for (const store of ['saveIDs', 'saves']) {
        const str = final[store][id];
        if (typeof str !== 'string') continue;
        let o;
        try { o = JSON.parse(str); } catch (e) { continue; }
        if (!o || !missing(o.folderID)) continue;
        o.folderID = null;
        name = o.characterName || name;
        setValue(store, id, JSON.stringify(o));
        moved = true;
      }
      if (moved) say && say('"' + name + '" moved to the Main Folder (its folder was deleted)');
    }
    return fixes;
  }

  async function sync(deps, mode) {
    const acc = { copies: [], restored: [], applied: [], skipped: [], customChanged: false };
    for (let attempt = 0; ; attempt++) {
      try { return await syncOnce(deps, mode, acc); } catch (e) {
        if (e && e.staleRead && attempt < 5) { await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); continue; }
        if (e && (e.refMoved || e.localChanged) && attempt < 3) {
          deps.log && deps.log(e.refMoved ? 'another device uploaded at the same time, retrying' : 'Pathbuilder saved during the sync, retrying');
          continue;
        }
        throw e;
      }
    }
  }

  // ---------------------------------------------------------------- GitHub adapter (http injected)

  function b64ToUtf8(b64) {
    const bin = atob(b64.replace(/\s/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    // fatal: invalid UTF-8 is an error, not silently replaced; ignoreBOM: a BOM is kept, so the text hashes back to the same blob.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  }

  class RateLimited extends Error {
    constructor(retryAt) { super('GitHub rate limit; paused until ' + new Date(retryAt).toLocaleTimeString()); this.rateLimited = true; this.retryAt = retryAt; }
  }

  /** http(method, url, bodyObj, headers) -> Promise<{status, json, headers}> (header names lower case) */
  function makeGitHub(http, repo, branch) {
    if (!validRepo(repo)) throw new Error('invalid repo name "' + repo + '" (expected owner/name)');
    if (!/^[A-Za-z0-9._-]+$/.test(branch) || branch.includes('..')) throw new Error('invalid branch name');
    const api = 'https://api.github.com/repos/' + repo;
    const etags = new Map();       // path -> {etag, json}
    const treeCache = new Map();   // tree sha -> Map(path -> blob sha); trees never change
    const commitCache = new Map(); // commit sha -> {tree, message}
    const blobCache = new Map();   // blob sha -> content; blobs never change

    async function call(method, path, body, okStatuses, opts) {
      const headers = {};
      const cached = opts && opts.etag ? etags.get(path) : null;
      if (cached) headers['If-None-Match'] = cached.etag;
      const url = api + path + (opts && opts.bust ? (path.includes('?') ? '&' : '?') + '_=' + Date.now() : '');
      const r = await http(method, url, body, headers);
      const h = r.headers || {};
      if (r.status === 304 && cached) return { status: 200, json: cached.json, headers: h };
      if (opts && opts.etag && r.status === 200 && h.etag) etags.set(path, { etag: h.etag, json: r.json });
      if ((okStatuses || [200, 201]).includes(r.status)) return r;
      const msg = (r.json && r.json.message) || '';
      if (r.status === 429 || (r.status === 403 && (/rate limit/i.test(msg) || h['x-ratelimit-remaining'] === '0'))) {
        let wait = 60;
        if (h['retry-after'] && isFinite(Number(h['retry-after']))) wait = Number(h['retry-after']);
        else if (h['x-ratelimit-reset'] && isFinite(Number(h['x-ratelimit-reset']))) wait = Number(h['x-ratelimit-reset']) - Date.now() / 1000;
        throw new RateLimited(Date.now() + Math.min(3600, Math.max(30, wait)) * 1000);
      }
      if (r.status >= 500) throw Object.assign(new Error('GitHub is having problems (' + r.status + '); will retry'), { offline: true });
      if (r.status === 401) throw new Error('GitHub rejected the token (401). Set a new token in sync settings.');
      if (r.status === 403 || r.status === 404) throw new Error('GitHub: no access to ' + repo + ' (' + r.status + ' ' + msg + '). Check the repo name and the token\'s permissions.');
      const e = new Error('GitHub ' + method + ' ' + path.split('?')[0] + ' failed: ' + r.status + ' ' + msg);
      e.status = r.status;
      throw e;
    }

    const gh = {
      /** Read access + the repo must be private. With write: also proves the token can write (creates a tiny unreferenced blob). */
      async checkAccess(opts) {
        const r = await call('GET', '');
        if (!r.json || r.json.private !== true) throw new Error(repo + ' is not private; refusing to sync character data to it');
        if (opts && opts.write) {
          const w = await http('POST', api + '/git/blobs', { content: 'pbsync write check', encoding: 'utf-8' }, {});
          if (w.status !== 201) throw new Error('the token can read ' + repo + ' but not write to it (needs Contents: Read and write)');
        }
        return true;
      },
      async getHead() {
        const r = await call('GET', '/git/ref/heads/' + branch, null, [200, 404, 409], { etag: true, bust: true });
        if (r.status !== 200) return null;
        const sha = r.json.object.sha;
        if (!commitCache.has(sha)) {
          const c = await call('GET', '/git/commits/' + sha);
          commitCache.set(sha, { tree: c.json.tree.sha, message: c.json.message });
        }
        const c = commitCache.get(sha);
        return { commit: sha, tree: c.tree, message: c.message };
      },
      /** How commit `to` relates to commit `from`: 'identical' | 'ahead' (to is newer) | 'behind' | 'diverged'. */
      async compare(from, to) {
        const r = await call('GET', '/compare/' + from + '...' + to + '?per_page=1', null, [200, 404]);
        if (r.status === 404) return 'unknown'; // e.g. the old head no longer exists: let the sync decide from content
        return r.json.status;
      },
      async getTree(treeSha) {
        if (treeCache.has(treeSha)) return new Map(treeCache.get(treeSha));
        const r = await call('GET', '/git/trees/' + treeSha + '?recursive=1');
        if (r.json.truncated) throw new Error('repo tree too large');
        const m = new Map();
        for (const e of r.json.tree) if (e.type === 'blob') m.set(e.path, e.sha);
        treeCache.clear(); treeCache.set(treeSha, m);
        return new Map(m);
      },
      async getBlob(sha) {
        if (blobCache.has(sha)) return blobCache.get(sha);
        const r = await call('GET', '/git/blobs/' + sha);
        let content;
        try { content = b64ToUtf8(r.json.content); } catch (e) { throw new BadFile('blob ' + sha, 'not valid UTF-8 text'); }
        if (blobCache.size > 300) blobCache.clear();
        blobCache.set(sha, content);
        return content;
      },
      async commit(parent, baseTree, files, message) {
        const entries = [];
        for (const f of files) {
          if (f.content.length > 100000) {
            const b = await call('POST', '/git/blobs', { content: f.content, encoding: 'utf-8' });
            entries.push({ path: f.path, mode: '100644', type: 'blob', sha: b.json.sha });
          } else {
            entries.push({ path: f.path, mode: '100644', type: 'blob', content: f.content });
          }
        }
        const t = await call('POST', '/git/trees', { base_tree: baseTree, tree: entries });
        const c = await call('POST', '/git/commits', { message, tree: t.json.sha, parents: [parent] });
        const u = await http('PATCH', api + '/git/refs/heads/' + branch, { sha: c.json.sha, force: false }, {});
        if (u.status === 422 || u.status === 409) {
          // Retry only if another device really moved the branch; otherwise report GitHub's actual error.
          // (Read twice with a pause: right after a write GitHub may still answer with the old head.)
          for (let i = 0; i < 2; i++) {
            const now = await call('GET', '/git/ref/heads/' + branch, null, [200], { bust: true });
            if (now.json.object.sha === c.json.sha) return { sha: c.json.sha, tree: t.json.sha }; // our update did land
            if (now.json.object.sha !== parent) throw new RefMoved();
            await new Promise((r) => setTimeout(r, 2000));
          }
          throw new Error('GitHub refused the upload: ' + u.status + ' ' + ((u.json && u.json.message) || ''));
        }
        if (u.status !== 200) await call('PATCH', '/git/refs/heads/' + branch, { sha: c.json.sha, force: false }, [200]);
        return { sha: c.json.sha, tree: t.json.sha };
      },

      // Presence: each device points its own branch presence/<device> at a parentless commit whose message says
      // whether Pathbuilder is open there. Prepared once per page load, so "closed" is a single request at pagehide.
      async presenceInit(device) {
        if (!validDevice(device)) throw new Error('invalid device name');
        const t = await call('POST', '/git/trees', { tree: [{ path: 'presence.json', mode: '100644', type: 'blob', content: '{}' }] });
        const closed = await call('POST', '/git/commits', { message: JSON.stringify({ device, closed: true }), tree: t.json.sha, parents: [] });
        return { device, tree: t.json.sha, closedCommit: closed.json.sha };
      },
      async setPresence(ctx, open) {
        let sha = ctx.closedCommit;
        if (open) sha = (await call('POST', '/git/commits', { message: JSON.stringify({ device: ctx.device, at: Date.now() }), tree: ctx.tree, parents: [] })).json.sha;
        const ref = 'heads/presence/' + ctx.device;
        const u = await http('PATCH', api + '/git/refs/' + ref, { sha, force: true }, {});
        if (u.status === 200) return;
        if (u.status === 422) { await call('POST', '/git/refs', { ref: 'refs/' + ref, sha }); return; }
        await call('PATCH', '/git/refs/' + ref, { sha, force: true }, [200]);
      },
      /** Sends the "closed" update without waiting for it (used while the page is going away). */
      presenceClosedNoWait(ctx) {
        try { http('PATCH', api + '/git/refs/heads/presence/' + ctx.device, { sha: ctx.closedCommit, force: true }, {}).catch(() => {}); } catch (e) { /* ignore */ }
      },
      async getPresence() {
        const r = await call('GET', '/git/matching-refs/heads/presence/', null, [200], { bust: true });
        const out = [];
        for (const ref of r.json || []) {
          const sha = ref.object.sha;
          if (!commitCache.has(sha)) {
            const c = await call('GET', '/git/commits/' + sha);
            commitCache.set(sha, { tree: c.json.tree.sha, message: c.json.message });
          }
          try { const info = JSON.parse(commitCache.get(sha).message); if (info && typeof info.device === 'string') out.push(info); } catch (e) { /* ignore */ }
        }
        return out;
      },
    };
    return gh;
  }

  const core = {
    TOMB, KINDS, pathOf, parsePath, validRepo, validDevice, filesFromSnapshot, opsForFile, gitBlobSha, shasOf,
    conflictCopy, charName, timestampOf, syncOnce, sync, makeGitHub, b64ToUtf8, folderFixOps, RefMoved, LocalChanged, StaleRead, Cancelled, RateLimited,
  };

  if (typeof module !== 'undefined' && module.exports) { module.exports = core; return; }

  // ---------------------------------------------------------------- browser part

  const DB_NAME = 'pathbuilder2e_db';
  const DEFAULT_REPO = 'DorEydan/pathbuilder-characters';
  const BRANCH = 'main';
  const PUSH_EVERY_MS = 30000;
  const PRESENCE_EVERY_MS = 4 * 60000;
  const PRESENCE_FRESH_MS = 9 * 60000;
  const STABLE_SCANS = 2;     // a changed record must look the same this many scans in a row before upload
  const GATE_SKIP_AFTER_MS = 15000;

  const gmGet = (k, d) => { try { const v = GM_getValue(k); return v === undefined ? d : v; } catch (e) { return d; } };
  const gmSet = (k, v) => { try { GM_setValue(k, v); } catch (e) { /* ignore */ } };
  // Per-device data lives in this browser's localStorage for the site: it is never copied between devices by a
  // userscript manager's cloud sync, and clearing the site's data clears it together with the characters.
  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } };
  const LS_DEVICE = 'pbsync:device', LS_LOG = 'pbsync:log', LS_RELOADED = 'pbsync:reloaded';

  function settings() {
    return { repo: gmGet('repo', DEFAULT_REPO), branch: BRANCH, token: gmGet('token', ''), device: lsGet(LS_DEVICE, '') };
  }
  const isConfigured = (s) => !!(s.token && validDevice(s.device) && validRepo(s.repo));

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  const logLines = lsGet(LS_LOG, []);
  function log(msg) {
    logLines.push({ t: Date.now(), m: String(msg) });
    while (logLines.length > 80) logLines.shift();
    lsSet(LS_LOG, logLines);
    try { console.log('[pbsync] ' + msg); } catch (e) { /* ignore */ }
    ui.renderLog();
  }

  function parseHeaders(raw) {
    const h = {};
    for (const line of String(raw || '').split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i > 0) h[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    return h;
  }

  /** The token is bound here and only ever sent to https://api.github.com/repos/... */
  function makeHttp(token) {
    return (method, url, body, headers) => new Promise((resolve, reject) => {
      let u;
      try { u = new URL(url); } catch (e) { reject(new Error('bad url')); return; }
      if (u.protocol !== 'https:' || u.hostname !== 'api.github.com' || !u.pathname.startsWith('/repos/')) {
        reject(new Error('refusing to send the token to ' + u.origin)); return;
      }
      GM_xmlhttpRequest({
        method, url,
        headers: Object.assign({
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          Authorization: 'Bearer ' + token,
          'Cache-Control': 'no-cache',
        }, body ? { 'Content-Type': 'application/json' } : {}, headers || {}),
        data: body ? JSON.stringify(body) : undefined,
        timeout: 30000,
        anonymous: true,
        nocache: true,
        onload: (r) => {
          if (!r.status) { reject(Object.assign(new Error('network error (offline?)'), { offline: true })); return; }
          let json = null;
          try { json = JSON.parse(r.responseText); } catch (e) { /* not json */ }
          resolve({ status: r.status, json, headers: parseHeaders(r.responseHeaders) });
        },
        onerror: () => reject(Object.assign(new Error('network error (offline?)'), { offline: true })),
        ontimeout: () => reject(Object.assign(new Error('network timeout'), { offline: true })),
      });
    });
  }

  // --- IndexedDB (only ever opens the existing Pathbuilder database, never creates or upgrades it)
  function openDb() {
    return new Promise((resolve) => {
      let req;
      try { req = indexedDB.open(DB_NAME); } catch (e) { resolve(null); return; }
      req.onupgradeneeded = () => { try { req.transaction.abort(); } catch (e) { /* ignore */ } };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => db.close();
        if (!REQUIRED_STORES.every((s) => db.objectStoreNames.contains(s))) { db.close(); resolve(null); return; }
        resolve(db);
      };
      req.onerror = (ev) => { if (ev && ev.preventDefault) ev.preventDefault(); resolve(null); };
      req.onblocked = () => resolve(null);
    });
  }
  async function dbExists() { const db = await openDb(); if (db) { db.close(); return true; } return false; }

  const local = {
    async read() {
      const db = await openDb();
      if (!db) throw Object.assign(new Error('Pathbuilder database not ready'), { noDb: true });
      try {
        const stores = REQUIRED_STORES.concat(OPTIONAL_STORES.filter((s) => db.objectStoreNames.contains(s)));
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(stores, 'readonly');
          const snap = {};
          for (const s of stores) {
            snap[s] = {};
            const st = tx.objectStore(s);
            const kq = st.getAllKeys();
            const vq = st.getAll();
            vq.onsuccess = () => { kq.result.forEach((k, i) => { snap[s][String(k)] = vq.result[i]; }); };
          }
          tx.oncomplete = () => resolve(snap);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('read aborted'));
        });
      } finally { db.close(); }
    },
    async apply(ops) {
      if (!ops.length) return;
      const db = await openDb();
      if (!db) throw new Error('Pathbuilder database not ready');
      try {
        const usable = ops.filter((op) => db.objectStoreNames.contains(op.store));
        if (usable.length !== ops.length) log((ops.length - usable.length) + ' item(s) skipped: this Pathbuilder has no place for them');
        if (!usable.length) return;
        const stores = [...new Set(usable.map((op) => op.store))];
        // One transaction: first re-read every record we are about to replace; if Pathbuilder changed any of them
        // since the snapshot the decisions were based on, abort without writing anything (the sync then retries).
        await new Promise((resolve, reject) => {
          const tx = db.transaction(stores, 'readwrite');
          let changed = false;
          const write = () => {
            try {
              for (const op of usable) {
                const st = tx.objectStore(op.store);
                if (op.value === null || op.value === undefined) st.delete(op.key); else st.put(op.value, op.key);
              }
            } catch (e) { try { tx.abort(); } catch (e2) { /* ignore */ } }
          };
          const checks = usable.filter((op) => 'expect' in op);
          let pending = checks.length;
          if (!pending) write();
          for (const op of checks) {
            const q = tx.objectStore(op.store).get(op.key);
            q.onsuccess = () => {
              if (q.result !== op.expect) changed = true;
              if (--pending === 0) { if (changed) { try { tx.abort(); } catch (e) { /* ignore */ } } else write(); }
            };
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => { if (!changed) reject(tx.error); };
          tx.onabort = () => reject(changed ? new LocalChanged() : (tx.error || new Error('write aborted')));
        });
      } finally { db.close(); }
    },
  };

  /** Sync state for one repo, bound when the page starts (settings changed later only apply after a reload). */
  function makeState(repo, branch) {
    const key = 'pbsync:state:' + repo + ':' + branch;
    return {
      get: async () => lsGet(key, {}),
      set: async (v) => { if (!lsSet(key, v)) throw new Error('could not save sync state in this browser (storage full or blocked)'); },
    };
  }

  // --- user interaction tracking (remote data is only written before the user touched Pathbuilder)
  let userTouched = false;
  let uiHost = null;
  for (const type of ['pointerdown', 'keydown', 'touchstart']) {
    window.addEventListener(type, (ev) => {
      if (uiHost && ev.composedPath && ev.composedPath().includes(uiHost)) return;
      userTouched = true;
    }, true);
  }

  // --- UI (in a closed shadow root: the page cannot read it and its CSS cannot leak in)
  const CSS = `
  :host{all:initial;color-scheme:dark}
  *{box-sizing:border-box}
  .wrap{font:13px/1.45 Roboto,system-ui,-apple-system,"Segoe UI",sans-serif;color:#e6ebf1}
  button{font:inherit;color:inherit;cursor:pointer;margin:0}
  button:disabled{opacity:.5;cursor:not-allowed;pointer-events:none}
  button:focus-visible,.pill:focus-visible{outline:2px solid #e65c2e;outline-offset:2px}
  .panel,.log,.card{scrollbar-width:thin;scrollbar-color:#344354 #131820}
  .pill{position:fixed;top:4px;right:12px;display:flex;align-items:center;gap:8px;min-height:28px;max-width:min(46vw,340px);padding:2px 10px;font-size:12px;border-radius:6px;background:#1a222c;border:1px solid #344354;cursor:pointer;user-select:none}
  .pill.has-action{padding-right:3px}
  .pill:not(.has-action)::after{content:"\\25BE";font-size:10px;color:#8c97a4;margin-left:-2px}
  .pill:hover{border-color:#4b5f77}
  .pill.hidden{display:none}
  .dot{width:8px;height:8px;border-radius:50%;flex:none;background:#7c8796}
  .pill[data-tone=ok] .dot{background:#3fb86b}
  .pill[data-tone=busy] .dot{background:#5aa0ff;animation:pulse 1s ease-in-out infinite}
  .pill[data-tone=warn] .dot{background:#f0a020}
  .pill[data-tone=err] .dot{background:#ef5350}
  .ptext{flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .paction{flex:none;min-height:22px;padding:2px 9px;border-radius:4px;border:1px solid #e65c2e;background:#2e1d16;color:#ffc7ad;font-size:12px;font-weight:600;line-height:1.2}
  .paction:hover{background:#3a221a}
  @keyframes pulse{50%{opacity:.35}}
  .panel{position:fixed;top:42px;right:12px;width:min(94vw,360px);max-height:calc(100vh - 54px);max-height:calc(100dvh - 54px);overflow:auto;background:#1c232d;border:1px solid #3d4f63;border-radius:6px;box-shadow:0 0 0 1px #090c10,0 12px 32px #000c;padding:12px 14px 14px}
  .phead{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px}
  .phead h3{margin:0;font-size:15px;font-weight:600;color:#fff}
  .x{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;margin:-4px -8px -4px 0;border-radius:4px;border:1px solid transparent;background:transparent;font-size:18px;line-height:1;color:#aeb8c4}
  .x:hover{border-color:#344354;color:#fff}
  .status{padding:9px 11px;border-radius:4px;background:#131820;border:1px solid #2a3644;border-left-width:3px;color:#e6ebf1;min-width:0;overflow-wrap:anywhere}
  .status[data-tone=ok]{border-left-color:#3fb86b}
  .status[data-tone=busy]{border-left-color:#5aa0ff}
  .status[data-tone=warn]{border-left-color:#f0a020;background:#1c1d18}
  .status[data-tone=err]{border-left-color:#ef5350;background:#221619;color:#ffd4d4}
  .statusrow{display:flex;justify-content:flex-end;margin-top:8px}
  label{display:block;margin:10px 0 4px;color:#aeb8c4;font-size:12px}
  input{width:100%;min-height:34px;padding:6px 9px;border-radius:4px;border:1px solid #344354;background:#131820;color:#e6ebf1;font:inherit}
  input::placeholder{color:#7c8796}
  input:focus{outline:none;border-color:#e65c2e;box-shadow:0 0 0 2px #e65c2e40}
  input:focus-visible{outline:2px solid #e65c2e;outline-offset:2px}
  .hint{margin-top:4px;color:#8c97a4;font-size:12px}
  .tokrow{display:flex;align-items:center;gap:8px}
  .tokrow span{flex:1;min-height:34px;display:flex;align-items:center;padding:6px 9px;border-radius:4px;background:#131820;border:1px solid #2a3644;color:#aeb8c4}
  .row{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;margin-top:12px}
  .btn{min-height:34px;min-width:84px;padding:6px 14px;border-radius:4px;border:1px solid #344354;background:#263140;color:#e6ebf1}
  .btn:hover{border-color:#4b5f77}
  .btn.pri{background:#bf421c;border-color:#bf421c;color:#fff;font-weight:600}
  .btn.pri:hover{background:#a83715;border-color:#a83715}
  .btn.danger{background:#2c1c20;border-color:#8c3a3a;color:#ffc2c2}
  .btn.danger:hover{background:#3b2228;border-color:#b54b4b;color:#fff}
  .msg{margin-top:8px;font-size:12px;color:#aeb8c4;min-width:0;overflow-wrap:anywhere}
  .msg.err{color:#ff9a9a}
  .msg:empty{display:none}
  .sect{margin-top:14px;padding-top:12px;border-top:1px solid #2a3644;color:#9aa7b8;font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase}
  .log{margin-top:6px;max-height:170px;overflow:auto;background:#131820;border:1px solid #2a3644;border-radius:4px;padding:0}
  .lrow{display:flex;gap:10px;padding:6px 10px;font-size:12px;line-height:1.4}
  .lrow+.lrow{border-top:1px solid #1e2733}
  .lrow .t{flex:none;min-width:58px;color:#8492a4;font-variant-numeric:tabular-nums}
  .lrow .m{color:#d0d6de;min-width:0;overflow-wrap:anywhere}
  .gate{position:fixed;inset:0;display:flex;overflow:auto;background:#090c10d9;padding:16px}
  .card{margin:auto;width:min(94vw,420px);max-height:calc(100vh - 32px);max-height:calc(100dvh - 32px);overflow:auto;background:#1c232d;border:1px solid #344354;border-radius:6px;box-shadow:0 12px 40px #000c;padding:18px 20px}
  .card.compact{width:min(94vw,340px)}
  .card h2{display:flex;align-items:center;gap:10px;margin:0 0 8px;font-size:16px;color:#fff}
  .card p{margin:8px 0 0;color:#c4ccd5}
  .card ul{margin:6px 0 0 18px;padding:0;color:#e6ebf1}
  .callout{margin-top:12px;padding:10px 12px;border:1px solid #3d382d;border-left:3px solid #f0a020;background:#171c24;border-radius:0 4px 4px 0;line-height:1.45;color:#dde3ea}
  .callout b{color:#fff}
  .spin{width:18px;height:18px;flex:none;border:2.5px solid #3f5166;border-top-color:#e65c2e;border-radius:50%;animation:rot .8s linear infinite}
  @keyframes rot{to{transform:rotate(360deg)}}
  @media (pointer:coarse){
    .pill{top:3px;min-height:32px}
    .pill::before{content:"";position:absolute;inset:-6px -4px}
    .paction{position:relative;min-height:28px;padding:3px 12px}
    .panel{top:46px;max-height:calc(100dvh - 58px)}
    .x{width:44px;height:44px;margin:-8px -10px -8px 0}
    .btn,input,.tokrow span{min-height:44px}
  }
  `;

  const ui = (() => {
    let shadow = null, wrap = null, pill = null, dotEl = null, textEl = null, actionEl = null, panel = null, gate = null;
    let status = { tone: 'idle', text: 'Sync starting…', action: null };
    let pendingToken = null;

    const el = (tag, attrs, ...kids) => {
      const e = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs || {})) {
        if (v === null || v === undefined) continue;
        if (k === 'class') e.className = v; else e.setAttribute(k, v);
      }
      for (const k of kids) if (k !== null && k !== undefined && k !== false) e.append(k);
      return e;
    };
    // Buttons only react to real user clicks (not to page scripts calling .click()).
    const onClick = (node, fn) => node.addEventListener('click', (ev) => { if (!ev.isTrusted) return; ev.stopPropagation(); fn(ev); });

    function init() {
      if (uiHost) return true;
      if (!document.documentElement) return false;
      uiHost = document.createElement('pbsync-ui');
      uiHost.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647';
      shadow = uiHost.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = CSS;
      wrap = el('div', { class: 'wrap' });
      shadow.append(style, wrap);
      dotEl = el('span', { class: 'dot' });
      textEl = el('span', { class: 'ptext' });
      actionEl = el('button', { class: 'paction', type: 'button' });
      onClick(actionEl, () => { if (status.action) status.action.run(); });
      pill = el('div', { class: 'pill', role: 'button', tabindex: '0', 'aria-label': 'Pathbuilder Sync' }, dotEl, textEl, actionEl);
      onClick(pill, () => togglePanel());
      pill.addEventListener('keydown', (ev) => { if (ev.isTrusted && (ev.key === 'Enter' || ev.key === ' ') && ev.target === pill) { ev.preventDefault(); togglePanel(); } });
      wrap.append(pill);
      document.documentElement.append(uiHost);
      new MutationObserver(() => { if (!uiHost.isConnected && document.documentElement) document.documentElement.append(uiHost); })
        .observe(document.documentElement, { childList: true });
      window.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && panel) togglePanel(false); }, true);
      window.addEventListener('pointerdown', (ev) => { if (panel && !(ev.composedPath && ev.composedPath().includes(uiHost))) togglePanel(false); }, true);
      render();
      return true;
    }

    function render() {
      if (!pill) return;
      pill.dataset.tone = status.tone;
      textEl.textContent = status.text;
      pill.title = status.long || status.text;
      actionEl.style.display = status.action ? '' : 'none';
      actionEl.textContent = status.action ? status.action.label : '';
      pill.classList.toggle('hidden', !!gate);
      pill.classList.toggle('has-action', !!status.action);
      if (panel) { const st = panel.querySelector('.status'); if (st) { st.textContent = status.long || status.text; st.dataset.tone = status.tone; } }
    }
    function setStatus(tone, text, action, long) { status = { tone, text, action: action || null, long: long || null }; render(); }

    function togglePanel(force) {
      const open = force !== undefined ? force : !panel;
      if (panel) { panel.remove(); panel = null; pendingToken = null; }
      if (!open || !wrap) return;
      const s = settings();
      const repo = el('input', { value: s.repo, spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off' });
      const device = el('input', { value: s.device, placeholder: 'legion, 9900 or tablet', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off' });
      const tokText = el('span', {}, s.token ? 'Saved on this device' : 'Not set');
      const tokBtn = el('button', { class: 'btn', type: 'button' }, s.token ? 'Replace…' : 'Paste token…');
      onClick(tokBtn, () => {
        // A native prompt: the token never goes through the page's DOM.
        const v = window.prompt('Paste the GitHub token for this device (fine-grained, only the characters repo, Contents: Read and write):', '');
        if (v && v.trim()) { pendingToken = v.trim(); tokText.textContent = 'New token ready (not saved yet)'; save.classList.add('pri'); }
      });
      const msg = el('div', { class: 'msg' });
      // Save is the main action only when something needs saving.
      const save = el('button', { class: isConfigured(s) ? 'btn' : 'btn pri', type: 'button' }, 'Save');
      for (const inp of [repo, device]) inp.addEventListener('input', () => save.classList.add('pri'));
      onClick(save, async () => {
        const dev = device.value.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
        const rp = repo.value.trim();
        const tok = pendingToken || settings().token;
        msg.className = 'msg err';
        if (!validDevice(dev)) { msg.textContent = 'Give this device a short name (letters, digits, dashes).'; return; }
        if (!validRepo(rp)) { msg.textContent = 'The repo must look like owner/name.'; return; }
        if (!tok) { msg.textContent = 'Paste a GitHub token first.'; return; }
        save.disabled = true;
        msg.className = 'msg'; msg.textContent = 'Checking access…';
        try {
          await makeGitHub(makeHttp(tok), rp, BRANCH).checkAccess({ write: true });
        } catch (e) {
          save.disabled = false;
          msg.className = 'msg err'; msg.textContent = e.message;
          return;
        }
        // Only now, after the check passed, store the new settings.
        gmSet('repo', rp); gmSet('token', tok); lsSet(LS_DEVICE, dev);
        pendingToken = null;
        log('settings saved for device "' + dev + '"');
        msg.className = 'msg'; msg.textContent = 'Saved. Reload Pathbuilder to sync with the new settings.';
        save.disabled = false;
        setStatus('warn', 'Reload to start syncing', { label: 'Reload', run: () => location.reload() });
      });
      const syncNow = el('button', { class: 'btn', type: 'button' }, 'Sync now');
      onClick(syncNow, () => app.tick(true));
      const close = el('button', { class: 'x', type: 'button', 'aria-label': 'Close' }, '×');
      onClick(close, () => togglePanel(false));
      panel = el('div', { class: 'panel', role: 'dialog', 'aria-label': 'Pathbuilder Sync settings' },
        el('div', { class: 'phead' }, el('h3', {}, 'Pathbuilder Sync'), close),
        el('div', { class: 'status', 'data-tone': status.tone }, status.long || status.text),
        isConfigured(s) ? el('div', { class: 'statusrow' }, syncNow) : null,
        el('div', { class: 'sect' }, 'Settings'),
        el('label', {}, 'This device\'s name'), device,
        el('label', {}, 'GitHub repo (private)'), repo,
        el('label', {}, 'GitHub token'),
        el('div', { class: 'tokrow' }, tokText, tokBtn),
        el('div', { class: 'hint' }, 'Fine-grained token, only this repo, Contents: Read and write.'),
        msg,
        el('div', { class: 'row' }, save),
        el('div', { class: 'sect' }, 'Recent activity'),
        el('div', { class: 'log' }));
      panel.addEventListener('click', (ev) => ev.stopPropagation());
      wrap.append(panel);
      renderLog();
    }

    function renderLog() {
      const box = panel && panel.querySelector('.log');
      if (!box) return;
      const rows = logLines.slice(-30).reverse().map((l) => {
        const d = new Date(l.t);
        const t = (Date.now() - l.t < 20 * 3600000) ? hhmm(l.t) : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hhmm(l.t);
        return el('div', { class: 'lrow' }, el('span', { class: 't' }, t), el('span', { class: 'm' }, l.m));
      });
      box.replaceChildren(...(rows.length ? rows : [el('div', { class: 'lrow' }, el('span', { class: 'm' }, 'No activity yet.'))]));
    }

    function showGate(...content) { showGateOpts({}, ...content); }
    function showGateOpts(opts, ...content) {
      if (!wrap) return;
      if (!gate) { gate = el('div', { class: 'gate' }); wrap.append(gate); }
      gate.replaceChildren(el('div', { class: opts.compact ? 'card compact' : 'card', role: 'dialog', 'aria-modal': 'true' }, ...content));
      if (panel) togglePanel(false);
      render();
    }
    function hideGate() { if (gate) { gate.remove(); gate = null; } render(); }
    const gateUp = () => !!gate;
    const button = (label, cls, fn) => { const b = el('button', { class: 'btn' + (cls ? ' ' + cls : ''), type: 'button' }, label); onClick(b, fn); return b; };

    return { el, init, setStatus, togglePanel, renderLog, showGate, showGateOpts, hideGate, gateUp, button };
  })();

  // --- app
  const app = (() => {
    let cfg = null;        // settings bound at page start: {repo, branch, device}; changes apply after a reload
    let gh = null, state = null;
    let busy = false, synced = false, pausedUntil = 0, presenceCtx = null, timersStarted = false;
    let otherTab = false, othersOpen = [], cancelled = false;
    // What the pill reflects, kept separately so a later event cannot paint over something that still matters.
    const flags = { error: null, offline: false, pendingFrom: null, customReload: false, waiting: 0, held: 0, lastOk: 0 };
    const stableCount = new Map(), lastSeen = new Map(), shaCache = new Map();

    function deps(extra) { return Object.assign({ gh, local, state, device: cfg.device, log, shaCache }, extra || {}); }
    function withLock(fn) {
      try { if (navigator.locks && navigator.locks.request) return navigator.locks.request('pbsync-sync', fn); } catch (e) { /* fall through */ }
      return fn();
    }
    // A tab that finished its startup holds the shared lock "pbsync-active" until it closes. A full sync (which writes
    // into the database) only runs while no other tab holds it, checked inside the sync lock so two tabs starting
    // together cannot both do it. On a reload the old page may still hold it for a moment, so look a few times.
    async function otherTabActive() {
      try {
        if (!navigator.locks || !navigator.locks.query) return false;
        for (let i = 0; i < 6; i++) {
          const q = await navigator.locks.query();
          if (!(q.held || []).some((l) => l.name === 'pbsync-active')) return false;
          await sleep(300);
        }
        return true;
      } catch (e) { return false; }
    }
    let markedActive = false;
    function markActive() {
      if (markedActive) return;
      markedActive = true;
      try { navigator.locks.request('pbsync-active', { mode: 'shared' }, () => new Promise(() => {})); } catch (e) { /* no Web Locks */ }
    }

    /** Recompute the pill from the flags, most important first. */
    function refresh() {
      const reload = { label: 'Reload', run: () => location.reload() };
      if (flags.error) { ui.setStatus('err', 'Sync error', { label: 'Details', run: () => ui.togglePanel(true) }, 'Sync error: ' + flags.error); return; }
      if (Date.now() < pausedUntil) { ui.setStatus('warn', 'Paused until ' + hhmm(pausedUntil), null, 'GitHub asked to slow down. Sync resumes at ' + hhmm(pausedUntil) + '.'); return; }
      if (flags.offline) { ui.setStatus('warn', 'Offline', null, 'No connection to GitHub. Your changes stay on this device and upload when the connection is back.'); return; }
      if (flags.customReload) { ui.setStatus('warn', 'Reload for custom content', reload, 'Custom content changed on another device. Reload to use it.'); return; }
      if (flags.pendingFrom) {
        ui.setStatus('warn', 'Newer on ' + flags.pendingFrom, reload, 'Characters were changed on ' + flags.pendingFrom + '. Reload to get them. Your changes to other characters keep uploading.');
        return;
      }
      if (!synced) {
        ui.setStatus('warn', 'Uploads only', reload, otherTab
          ? 'Pathbuilder is open in another tab of this browser. This tab only uploads; close the other tab and reload to get changes from your other devices.'
          : 'Changes from your other devices are not loaded in this tab yet (the startup sync did not finish). Your changes still upload. Reload to load theirs.');
        return;
      }
      if (flags.held) { ui.setStatus('warn', 'Reload to confirm', reload, flags.held + ' deletion(s) or restored character(s) need your confirmation; it is asked on reload.'); return; }
      if (flags.waiting) { ui.setStatus('busy', 'Saving…', null, flags.waiting + ' change(s) will upload once Pathbuilder has finished saving them.'); return; }
      const when = flags.lastOk ? hhmm(flags.lastOk) : '';
      const open = othersOpen.map((p) => p.device);
      if (open.length) { ui.setStatus('warn', 'Open on ' + open.join(', '), null, 'Up to date (' + when + '). Pathbuilder is also open on ' + open.join(', ') + ': editing the same character in both places makes a copy.'); return; }
      ui.setStatus('ok', 'Synced ' + when, null, 'Up to date as of ' + when + '.');
    }

    function noteError(e, where) {
      if (e && e.cancelled) return;
      if (e && e.rateLimited) { pausedUntil = e.retryAt; log(where + ': ' + e.message); refresh(); return; }
      if (e && e.offline) { flags.offline = true; refresh(); return; }
      flags.error = (e && e.message) || String(e);
      log(where + ' failed: ' + flags.error);
      refresh();
    }

    function confirmDialog(title, intro, names, keepLabel, otherLabel) {
      return new Promise((resolve) => {
        ui.showGate(
          ui.el('h2', {}, title),
          ui.el('p', {}, intro),
          ui.el('ul', {}, ...names.slice(0, 8).map((n) => ui.el('li', {}, n)), names.length > 8 ? ui.el('li', {}, '…and ' + (names.length - 8) + ' more') : null),
          ui.el('div', { class: 'row' }, ui.button(otherLabel, 'danger', () => resolve(true)), ui.button(keepLabel, 'pri', () => resolve(false))));
      });
    }

    const syncingGate = () => ui.showGateOpts({ compact: true }, ui.el('h2', {}, ui.el('span', { class: 'spin' }), 'Syncing characters…'), ui.el('p', {}, 'Getting the latest versions before you open a character.'));

    /** The only place remote data is written into Pathbuilder's database. Runs once, at page start. */
    async function fullSync(gated) {
      busy = true;
      cancelled = false;
      let skipTimer = null;
      const armSkip = () => {
        clearTimeout(skipTimer);
        skipTimer = setTimeout(() => {
          ui.showGate(
            ui.el('h2', {}, ui.el('span', { class: 'spin' }), 'Still syncing…'),
            ui.el('p', {}, 'The connection is slow. If you continue now, characters changed on your other devices are not loaded until you reload.'),
            ui.el('div', { class: 'row' }, ui.button('Continue without them', '', () => { cancelled = true; ui.hideGate(); refresh(); })));
        }, GATE_SKIP_AFTER_MS);
      };
      const ask = (fn) => async (names) => {
        clearTimeout(skipTimer);
        const r = await fn(names);
        if (gated) { syncingGate(); armSkip(); } else ui.hideGate();
        return r;
      };
      if (gated) { syncingGate(); armSkip(); }
      ui.setStatus('busy', 'Syncing…');
      try {
        const r = await withLock(async () => {
          try {
            if (await otherTabActive()) throw Object.assign(new Error('another Pathbuilder tab is open in this browser'), { otherTab: true });
            return await syncFull();
          } finally { markActive(); }
        });
        async function syncFull() { return sync(deps({
          isCancelled: () => cancelled,
          confirmDeletes: ask((names) => confirmDialog('Items synced before are missing here',
            'They were deleted on this device, or this browser\'s data was cleared. Restoring them is the safe choice.', names, 'Restore them here', 'Delete them everywhere')),
          confirmRestores: ask((names) => confirmDialog('Deleted characters are back on this device',
            'They were deleted on another device (or this device has no sync history for them), but this device still has them, for example after restoring a backup.', names, 'Keep them deleted', 'Bring them back everywhere')),
        }), 'full'); }
        clearTimeout(skipTimer);
        synced = true;
        flags.offline = false; flags.error = null; flags.lastOk = Date.now();
        const parts = [];
        if (r.applied.length) parts.push(r.applied.length + ' from other devices');
        if (r.pushed.length) parts.push(r.pushed.length + ' uploaded');
        log('startup sync: ' + (parts.length ? parts.join(', ') : 'nothing changed'));
        if (r.customChanged) {
          // Pathbuilder caches custom content at startup; reload once so the new content is used.
          const last = Number(sessionStorage.getItem(LS_RELOADED) || 0);
          if (gated && !userTouched && Date.now() - last > 60000) { sessionStorage.setItem(LS_RELOADED, String(Date.now())); location.reload(); return; }
          flags.customReload = true;
        }
        const notes = [];
        for (const n of r.copies) notes.push(ui.el('div', { class: 'callout' }, ui.el('b', {}, n), ' was changed here and on another device (or this device had an older copy). The synced version keeps the name; this device\'s version is saved next to it as a copy marked with the device name.'));
        if (r.restored.length) notes.push(ui.el('p', {}, r.restored.length + ' missing item(s) were restored from the sync.'));
        if (r.skipped.length) notes.push(ui.el('p', {}, r.skipped.length + ' file(s) in the repo were not usable and were skipped (see the log).'));
        if (notes.length) {
          ui.showGate(ui.el('h2', {}, r.copies.length ? (r.copies.length === 1 ? 'Copy saved' : r.copies.length + ' copies saved') : 'Sync notice'), ...notes,
            ui.el('div', { class: 'row' }, ui.button('OK', 'pri', () => ui.hideGate())));
        } else ui.hideGate();
      } catch (e) {
        clearTimeout(skipTimer);
        ui.hideGate();
        synced = false;
        if (e && e.otherTab) { otherTab = true; log('another Pathbuilder tab is open in this browser: this tab only uploads'); return; }
        if (e && e.cancelled) log('startup sync skipped; this tab only uploads until reload');
        noteError(e, 'startup sync');
      } finally { busy = false; refresh(); }
    }

    /** Upload-only pass (never writes to Pathbuilder's database). flush: upload right away what is stable. */
    async function tick(flush) {
      if (busy || !gh || Date.now() < pausedUntil) return;
      busy = true;
      try {
        await withLock(async () => {
          // Count observations here, once per pass (not inside sync, which may retry): a changed record must look
          // the same in STABLE_SCANS passes in a row (or across a short re-read when flushing) before it uploads.
          const files = filesFromSnapshot(await local.read());
          const now = await core.shasOf(files, shaCache);
          let stable;
          if (flush) {
            await sleep(700);
            const again = await core.shasOf(filesFromSnapshot(await local.read()), shaCache);
            stable = (p, sha) => now.get(p) === sha && again.get(p) === sha;
          } else {
            for (const [p, sha] of now) {
              if (lastSeen.get(p) === sha) stableCount.set(p, (stableCount.get(p) || 1) + 1); else stableCount.set(p, 1);
              lastSeen.set(p, sha);
            }
            for (const p of [...lastSeen.keys()]) if (!now.has(p)) { lastSeen.delete(p); stableCount.delete(p); }
            stable = (p, sha) => lastSeen.get(p) === sha && (stableCount.get(p) || 0) >= STABLE_SCANS;
          }
          const r = await sync(deps({ pushFilter: stable }), 'push');
          flags.error = null; flags.offline = false;
          if (r.pushed.length) log('uploaded ' + r.pushed.length + ' change(s)');
          if (r.held.length && r.held.length !== flags.held) log(r.held.length + ' deletion(s) or restored character(s) wait for a reload to be confirmed');
          flags.held = r.held.length;
          flags.waiting = r.waiting;
          flags.pendingFrom = r.pending.length ? (r.author && r.author !== cfg.device ? r.author : 'another device') : null;
          if (!flags.waiting && !flags.held && !r.pending.length) flags.lastOk = Date.now();
        });
      } catch (e) { noteError(e, 'sync'); } finally { busy = false; refresh(); }
    }

    async function presenceStart() {
      try {
        if (!presenceCtx) presenceCtx = await gh.presenceInit(cfg.device);
        await presenceBeat();
      } catch (e) { if (e && e.rateLimited) { pausedUntil = e.retryAt; refresh(); } }
    }
    async function presenceBeat() {
      if (!presenceCtx || Date.now() < pausedUntil) return;
      try {
        if (document.visibilityState === 'visible') await gh.setPresence(presenceCtx, true);
        const list = await gh.getPresence();
        othersOpen = list.filter((p) => p.device !== cfg.device && !p.closed && typeof p.at === 'number' && Date.now() - p.at < PRESENCE_FRESH_MS);
        refresh();
      } catch (e) { if (e && e.rateLimited) { pausedUntil = e.retryAt; refresh(); } }
    }

    function startTimers() {
      if (timersStarted) return;
      timersStarted = true;
      setInterval(() => { if (document.visibilityState === 'visible') tick(false); else refresh(); }, PUSH_EVERY_MS);
      setInterval(() => { if (document.visibilityState === 'visible') presenceBeat(); }, PRESENCE_EVERY_MS);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          tick(true);
          if (presenceCtx) gh.presenceClosedNoWait(presenceCtx);
        } else { tick(false); presenceBeat(); }
      });
      window.addEventListener('pagehide', () => { if (presenceCtx) gh.presenceClosedNoWait(presenceCtx); });
      window.addEventListener('online', () => { flags.offline = false; tick(false); });
    }

    async function start() {
      if (!ui.init()) { setTimeout(start, 50); return; }
      const s = settings();
      if (!isConfigured(s)) {
        ui.setStatus('warn', 'Sync not set up', { label: 'Set up', run: () => ui.togglePanel(true) });
        return;
      }
      cfg = { repo: s.repo, branch: s.branch, device: s.device };
      gh = makeGitHub(makeHttp(s.token), cfg.repo, cfg.branch);
      state = makeState(cfg.repo, cfg.branch);
      const existed = await dbExists();
      // Gate right away, before Pathbuilder's start screen can be used.
      const gated = existed && !userTouched;
      if (gated) syncingGate();
      // The repo must still be private before anything is uploaded from this page.
      try { await gh.checkAccess(); } catch (e) {
        ui.hideGate();
        if (e && (e.offline || e.rateLimited)) { noteError(e, 'startup'); markActive(); presenceStart(); startTimers(); return; }
        noteError(e, 'startup'); return; // not private / no access: do not sync at all
      }
      if (!existed) {
        ui.setStatus('idle', 'Waiting for Pathbuilder');
        while (!(await dbExists())) await sleep(500);
      }
      // Remote data may be written into the database only if the user could not have opened a character yet:
      // behind the gate, or in a database created during this page load (nothing synced is open in it).
      if (gated || !existed) await fullSync(gated);
      else {
        ui.hideGate();
        markActive();
        log('Pathbuilder was used before sync could start: uploads only');
        refresh();
      }
      presenceStart();
      startTimers();
    }

    return { start, tick };
  })();

  try { GM_registerMenuCommand('Pathbuilder Sync settings', () => ui.togglePanel(true)); } catch (e) { /* optional */ }

  app.start();
})();
