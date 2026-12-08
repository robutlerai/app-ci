// npm-resolve.mjs: how the test hook answers a bare specifier from a pinned package's provenance.json (app-ci v1.2).
//
// `resolveNpm` is self-contained on purpose: run.mjs embeds its source text in the resolve hook (a data: module that
// cannot import a sibling file), and npm-resolve.test.mjs tests the same function. It takes the specifier and the
// table of pinned packages ({ <package>: { dir: <file URL ending in '/'>, imports: { <specifier>: <path> } } }) and
// answers the file URL, or null when no pinned package owns the specifier.
//
// provenance.json's bytes are checked against the lock before this runs, so the containment below is defence in
// depth: a path that is absolute, scheme-qualified or climbs with '..' (in any spelling the URL parser treats as a
// segment, '%2e%2e' included) is refused by name, and the resolved URL must still lie inside the package's own folder.
export function resolveNpm(s, NPM) {
  const p = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:\/|$)/.exec(s);
  const t = p && Object.prototype.hasOwnProperty.call(NPM, p[1]) ? NPM[p[1]] : null;
  if (!t) return null;
  const own = (k) => Object.prototype.hasOwnProperty.call(t.imports, k) && typeof t.imports[k] === 'string';
  let path;
  if (own(s)) path = t.imports[s];
  else {
    const k = Object.keys(t.imports).filter((x) => x.endsWith('/') && s.startsWith(x) && own(x)).sort((a, b) => b.length - a.length)[0];
    if (k === undefined) throw new Error('test-libs: ' + s + ' is not an entry of the pinned ' + p[1]);
    path = (t.imports[k] ? t.imports[k].replace(/\/?$/, '/') : '') + s.slice(k.length);
  }
  const refuse = (why) => { throw new Error('test-libs: ' + s + ' resolves to ' + JSON.stringify(path) + ' in ' + p[1] + ', ' + why); };
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) refuse('a scheme-qualified path');
  if (/^[\/\\]/.test(path)) refuse('an absolute path');
  if (path.split(/[\/\\]/).some((seg) => seg === '..' || /^(\.|%2e){2}$/i.test(seg))) refuse('a path that climbs out with ..');
  const u = new URL(path, t.dir);
  u.search = ''; u.hash = '';
  if (!u.href.startsWith(t.dir)) refuse('a path outside the package folder');
  return u.href;
}
