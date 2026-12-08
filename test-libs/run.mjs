// run.mjs: run an app repository's tests against exactly the libraries the app loads (app-ci v1.2).
//
// An app that left the portal loads shared code from pinned library releases: app/widget.json `libs` maps a name to the
// root hash of one release tree (`"shared": "5d7cd762..."`), and the platform serves that tree at
// <lib origin>/lib/<name>/<root>/<path>. The portal is where the app's tests used to run, beside the portal's own copy of
// that code; in the repository the code exists only as the pinned release. This script puts the pinned files back
// beside the app and runs the tests there, unchanged:
//
//   .ci/widgets/<type>/     a copy of app/ plus test/*.test.mjs (check.mjs excepted), so './x' in a test is the app's x
//   .ci/widgets/shared/     the pinned `shared` release, so '../shared/x' in a test is the release's x
//   .ci/lib/<name>/         any other pinned release
//
// and a resolve hook maps '@<name>/x' (the app's own imports) and '/widgets/shared/x' (the page-URL form shared code
// still uses inside itself) onto those folders, and drops the '?v=' cache key from every file under .ci/, so one file
// is one module however it is named.
//
// What is fetched is pinned twice. The URL names the release root, which is the hash of the release's whole tree, and
// test/libs.lock.json records the sha256 of every file the tests need: a byte that differs from the lock fails the run
// before any test starts, whichever environment answered. `--write-lock` (run by a person, then committed) walks the
// imports of the tests and the app into the release, adds test/libs.json's extra files (what a test reads by a name it
// builds, a .wasm or a .json), and writes the lock. In CI the lock alone decides what is fetched.
//
// A vendored npm package pinned with its root (`"yjs": "npm:yjs@13.6.30#<root>"`, what a release freezes) is
// materialised the same way since v1.2: the platform serves it at <lib origin>/lib/npm/<package>/<root>/<path>, its
// provenance.json maps each bare specifier the package answers ('yjs', 'lib0/encoding') to a file in that tree, and the
// resolve hook uses exactly that table, as the frame's import map does. So a test that imports 'yjs' gets the yjs the
// app loads, patch included, and a package reaching another by bare specifier (yjs -> lib0) gets the other's pin. The
// lock records these files under "npm:<package>" with the same sha256 rule; provenance.json and package.json (which
// tells node the module type) are always locked. A pin without a root (a draft's), or a bare specifier no pinned
// package answers, is not materialised and fails with its name.
//
// Usage, from the app repository's root:  node <app-ci>/test-libs/run.mjs [--write-lock [--lock-only]] [--portal URL] [--only a.test.mjs,b.test.mjs]
// No dependencies; node 22.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolveNpm } from './npm-resolve.mjs';

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const WRITE = flag('--write-lock');
const PORTAL = (opt('--portal', process.env.ROBUTLER_PORTAL || 'https://dev.robutler.net')).replace(/\/+$/, '');
const ONLY = opt('--only', '') ? opt('--only', '').split(',') : null;
const die = (m) => { console.error('test-libs: ' + m); process.exit(2); };

const REPO = process.cwd();
const TYPE = JSON.parse(readFileSync('robutler.json', 'utf8')).widgetType;
if (!/^[a-z0-9-]+$/.test(TYPE || '')) die('robutler.json names no widgetType');
const manifest = JSON.parse(readFileSync('app/widget.json', 'utf8'));
const ROOT_RE = /^[0-9a-f]{64}$/;
// Only releases pinned by root are materialised; the name must be a plain path segment, it becomes a folder name.
const LIBS = Object.fromEntries(Object.entries(manifest.libs || {}).filter(([n, v]) => typeof v === 'string' && ROOT_RE.test(v) && /^[a-z0-9][a-z0-9._-]*$/.test(n)));
// Vendored npm packages pinned by root: the `libs` key must BE the package (the platform's rule), and the value carries
// the root its release froze. Keyed in this script as 'npm:<package>', which no first-party name can spell.
const NPM_PIN_RE = /^npm:((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)@([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+esm)?)#([0-9a-f]{64})$/;
// A draft pin (no root) is the platform's other legal form: it follows the newest release of that version, so there
// is no fixed tree to fetch, and it is listed, not materialised. Anything else that starts with 'npm:' is a typo or a
// key that is not its package, and fails the run by name rather than reading as "not pinned".
const NPM_DRAFT_RE = /^npm:((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)@([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+esm)?)$/;
const DRAFT = [];
for (const [n, v] of Object.entries(manifest.libs || {})) {
  if (typeof v !== 'string' || !v.startsWith('npm:')) continue;
  const m = NPM_PIN_RE.exec(v) || NPM_DRAFT_RE.exec(v);
  if (!m) die(`app/widget.json libs.${n} is ${JSON.stringify(v)}, which is no npm pin (npm:<package>@<version>[#<root>])`);
  if (m[1] !== n) die(`app/widget.json libs.${n} pins ${m[1]}; an npm pin's key must be its package`);
  if (m[3]) LIBS['npm:' + n] = m[3];
  else DRAFT.push(n);
}
if (DRAFT.length) console.log('test-libs: not materialised (pinned without a root): ' + DRAFT.join(', '));
const isNpm = (name) => name.startsWith('npm:');
const libDir = (name) => (name === 'shared' ? join(REPO, '.ci/widgets/shared') : isNpm(name) ? join(REPO, '.ci/npm', name.slice(4)) : join(REPO, '.ci/lib', name));
// provenance.json `imports` of each pinned package, filled before any walk or run: bare specifier -> path in its tree.
const NPM_IMPORTS = {};
const NPM_ALWAYS = ['provenance.json', 'package.json'];
// The package a bare specifier names ('@a/b/c' -> '@a/b', 'lib0/x' -> 'lib0'), when that package is pinned.
const npmPkg = (spec) => { const m = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:\/|$)/.exec(spec); return m && LIBS['npm:' + m[1]] ? m[1] : null; };
// A bare specifier through its package's table: the exact key, else the longest folder key ('lib0/' -> '') it starts with.
function npmTarget(spec) {
  const pkg = npmPkg(spec);
  const t = pkg && NPM_IMPORTS[pkg];
  if (!t) return null;
  if (typeof t[spec] === 'string') return ['npm:' + pkg, safeRel(t[spec])];
  const k = Object.keys(t).filter((x) => x.endsWith('/') && spec.startsWith(x)).sort((a, b) => b.length - a.length)[0];
  return k ? ['npm:' + pkg, safeRel(posix.join(t[k] || '.', spec.slice(k.length)))] : null;
}
const LOCK = 'test/libs.lock.json';
const sha = (b) => createHash('sha256').update(b).digest('hex');
// A path inside a release: relative, no '.' or '..' segments after normalising, no scheme.
const safeRel = (p) => { const n = posix.normalize(p); return n && !n.startsWith('/') && !n.startsWith('..') && !n.split('/').includes('..') && !/^[a-z]+:/i.test(n) ? n : null; };

async function libOrigin() {
  if (process.env.LIB_ORIGIN) return process.env.LIB_ORIGIN.replace(/\/+$/, '');
  const r = await fetch(PORTAL + '/api/runtime-config.js', { redirect: 'error', signal: AbortSignal.timeout(20_000) });
  const m = r.ok ? /"sandboxOrigin":("(?:[^"\\]|\\.)*"|null)/.exec(await r.text()) : null;
  return ((m && JSON.parse(m[1])) || PORTAL).replace(/\/+$/, '');
}
// Three tries a file: a dropped connection is not a missing file. A 404 is an answer and is not retried.
async function get(origin, name, path) {
  const base = isNpm(name) ? `${origin}/lib/npm/${name.slice(4)}` : `${origin}/lib/${name}`;
  const url = `${base}/${LIBS[name]}/${path.split('/').map(encodeURIComponent).join('/')}`;
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
      if (r.ok) return Buffer.from(await r.arrayBuffer());
      if (r.status < 500 || i >= 3) return null;
    } catch (e) { if (i >= 3) throw e; }
    await new Promise((res) => setTimeout(res, 2000 * i));
  }
}

// Specifiers a module names: static and dynamic imports, plus string literals that look like a sibling file a module
// loads at run time (a worker, a .wasm, a .json); the literals are best effort and only widen what the lock writer tries.
const SPEC = /(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|['"`]((?:\.{1,2}\/|\/widgets\/shared\/|@[a-z0-9._-]+\/)[^'"`\s]+\.(?:mjs|js|wasm|json|wgsl|txt))(?:\?v=\d+)?['"`]/g;
const specs = (src) => [...src.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(SPEC)].map((m) => (m[1] || m[2] || m[3] || m[4]).replace(/[?#].*$/, ''));
// Where a specifier lands, as [lib, path] inside a release, or null when it is the app's own file or not a library.
function intoLib(spec, from /* [lib, path] or null for an app/test file */) {
  if (npmPkg(spec)) return npmTarget(spec) || [spec, null];
  if (spec.startsWith('/widgets/shared/') && LIBS.shared) return ['shared', safeRel(spec.slice('/widgets/shared/'.length))];
  const at = /^@([a-z0-9._-]+)\/(.+)$/.exec(spec);
  if (at && LIBS[at[1]]) return [at[1], safeRel(at[2])];
  if (spec.startsWith('.') && from) return [from[0], safeRel(posix.join(posix.dirname(from[1]), spec))];
  if (spec.startsWith('../shared/') && !from && LIBS.shared) return ['shared', safeRel(spec.slice('../shared/'.length))];
  return null;
}

// Each pinned package's import table, from its provenance.json (fetched when writing the lock, read from the
// materialised tree when running, where the lock has already checked its bytes). When running, only the packages the
// lock holds are materialised, so only theirs are read: an app pins every package its frames load, and a test reaches
// few of them (a pin no test imports has no lock entry, and asking for its provenance would fail every run). A test
// that imports a pinned package the lock does not hold finds no mapping and fails on the import, which names it.
async function loadNpmTables(origin, fromDisk) {
  const locked = fromDisk ? new Set(Object.keys(JSON.parse(readFileSync(LOCK, 'utf8'))).filter(isNpm)) : null;
  const skipped = [];
  for (const name of Object.keys(LIBS).filter(isNpm)) {
    if (locked && !locked.has(name)) { skipped.push(name.slice(4)); continue; }
    const bytes = fromDisk ? (existsSync(join(libDir(name), 'provenance.json')) ? readFileSync(join(libDir(name), 'provenance.json')) : null) : await get(origin, name, 'provenance.json');
    if (!bytes) die(`${name} ${LIBS[name]} has no provenance.json`);
    const p = JSON.parse(bytes.toString('utf8'));
    if (p.package !== name.slice(4)) die(`${name} ${LIBS[name]}: provenance.json is for ${p.package}`);
    NPM_IMPORTS[name.slice(4)] = Object.fromEntries(Object.entries(p.imports || {}).filter(([k, v]) => typeof v === 'string' && (k === p.package || k.startsWith(p.package + '/'))));
  }
  if (skipped.length) console.log(`test-libs: pinned, not reached by any test (not materialised): ${skipped.join(', ')}`);
}

async function writeLock(origin) {
  await loadNpmTables(origin, false);
  const extra = existsSync('test/libs.json') ? JSON.parse(readFileSync('test/libs.json', 'utf8')) : {};
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
  const seeds = [...walk('app'), ...walk('test')].filter((f) => /\.(m?js|html)$/.test(f));
  const queue = [];
  for (const f of seeds) for (const s of specs(readFileSync(f, 'utf8'))) { const t = intoLib(s, null); if (t && !t[1] && npmPkg(s)) die(`${s} is not an entry of ${npmPkg(s)} (named in ${f})`); if (t && t[1]) queue.push([...t, true]); }
  // A package that is reached gets its provenance and package.json too; a missing package.json is not an error.
  const reached = new Set();
  for (const [name, list] of Object.entries(extra)) for (const p of list) { const r = safeRel(p); if (!LIBS[name] || !r) die(`test/libs.json names ${name}/${p}, which is no pinned release path`); queue.push([name, r, true]); }
  const lock = {};
  const seen = new Set();
  while (queue.length) {
    const [name, path, needed] = queue.shift();
    const key = name + '/' + path;
    if (seen.has(key)) continue;
    seen.add(key);
    const bytes = await get(origin, name, path);
    if (!bytes) { if (needed) die(`${key} is not in release ${LIBS[name]} (named by the app, a test or test/libs.json)`); continue; }
    (lock[name] ||= { root: LIBS[name], files: {} }).files[path] = sha(bytes);
    if (isNpm(name) && !reached.has(name)) { reached.add(name); queue.push([name, 'provenance.json', true], [name, 'package.json', false]); }
    if (/\.m?js$/.test(path)) for (const s of specs(bytes.toString('utf8'))) { const t = intoLib(s, [name, path]); if (t && t[1]) queue.push([...t, false]); }
  }
  for (const v of Object.values(lock)) v.files = Object.fromEntries(Object.entries(v.files).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(LOCK, JSON.stringify(lock, null, 2) + '\n');
  console.log(`test-libs: wrote ${LOCK}: ` + Object.entries(lock).map(([n, v]) => `${n} ${Object.keys(v.files).length} file(s)`).join(', '));
}

async function materialise(origin) {
  if (!existsSync(LOCK)) die(`no ${LOCK}; run with --write-lock once and commit it`);
  const lock = JSON.parse(readFileSync(LOCK, 'utf8'));
  for (const [name, v] of Object.entries(lock)) {
    if (v.root !== LIBS[name]) die(`${LOCK} is for ${name} ${v.root}, app/widget.json pins ${LIBS[name] || 'nothing'}; run --write-lock again`);
    if (isNpm(name) && !v.files['provenance.json']) die(`${LOCK} locks ${name} without its provenance.json; run --write-lock again`);
    for (const [p, want] of Object.entries(v.files)) {
      const path = safeRel(p);
      if (!path) die(`${LOCK} names ${name}/${p}, which is no release path`);
      const bytes = await get(origin, name, path);
      if (!bytes) die(`${name}/${path} is not served for ${v.root}`);
      const got = sha(bytes);
      if (got !== want) die(`${name}/${path} is ${got}, the lock says ${want}`);
      const out = join(libDir(name), path);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, bytes);
    }
  }
}

const hookSource = () => `
const MAP = ${JSON.stringify(Object.fromEntries(Object.keys(LIBS).filter((n) => !isNpm(n)).map((n) => [n, pathToFileURL(libDir(n) + '/').href])))};
const NPM = ${JSON.stringify(Object.fromEntries(Object.keys(NPM_IMPORTS).map((p) => [p, { dir: pathToFileURL(libDir('npm:' + p) + '/').href, imports: NPM_IMPORTS[p] }])))};
const CI = ${JSON.stringify(pathToFileURL(join(REPO, '.ci') + '/').href)};
const bare = (u) => { const x = new URL(u); x.search = ''; x.hash = ''; return x.href; };
${resolveNpm.toString()}
export async function resolve(s, c, next) {
  const n = resolveNpm(s, NPM);
  if (n) return { url: n, shortCircuit: true };
  let m = /^@([a-z0-9._-]+)\\/(.+)$/.exec(s);
  if (m && MAP[m[1]]) return { url: bare(new URL(m[2], MAP[m[1]]).href), shortCircuit: true };
  if (s.startsWith('/widgets/shared/') && MAP.shared) return { url: bare(new URL(s.slice(16), MAP.shared).href), shortCircuit: true };
  const r = await next(s, c);
  return r.url && r.url.startsWith(CI) ? { ...r, url: bare(r.url) } : r;
}`;

const origin = await libOrigin();
if (WRITE) await writeLock(origin);
if (flag('--lock-only')) process.exit(0);
rmSync(join(REPO, '.ci'), { recursive: true, force: true });
await materialise(origin);
await loadNpmTables(origin, true);
const work = join(REPO, '.ci/widgets', TYPE);
cpSync('app', work, { recursive: true });
const tests = readdirSync('test').filter((f) => f.endsWith('.test.mjs') && (!ONLY || ONLY.includes(f))).sort();
for (const t of tests) cpSync(join('test', t), join(work, t));
// Copy any non-test helper a test imports from its own folder (test/*.mjs other than check.mjs).
for (const f of readdirSync('test')) if (/\.m?js$/.test(f) && !f.endsWith('.test.mjs') && f !== 'check.mjs') cpSync(join('test', f), join(work, f));
const hook = join(REPO, '.ci/register.mjs');
// A release may ship its own page-URL hook (shared's params/node-widgets.mjs, which a test imports first). Hooks run
// last-registered first, so it is loaded here BEFORE this runner's hook: this one then answers first, and every file
// resolves to one URL with no cache key, whoever names it and with whichever '?v=' (a release tree re-keys the app's
// own imports by content, a test still names the portal's numbers). One file is one module, as on the page.
const pre = existsSync(join(libDir('shared'), 'params/node-widgets.mjs')) && LIBS.shared ? `await import(${JSON.stringify(pathToFileURL(join(libDir('shared'), 'params/node-widgets.mjs')).href)});\n` : '';
writeFileSync(hook, pre + `import { register } from 'node:module';\nregister('data:text/javascript,' + encodeURIComponent(${JSON.stringify(hookSource())}));\n`);
let failed = 0;
for (const t of tests) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, t], { cwd: work, stdio: 'inherit' });
  const ok = r.status === 0;
  if (!ok) failed++;
  console.log(`test-libs: ${ok ? 'ok  ' : 'FAIL'} ${t} rc=${r.status ?? r.signal} ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}
console.log(`test-libs: ${tests.length - failed} of ${tests.length} test file(s) passed`);
process.exit(failed ? 1 : 0);
