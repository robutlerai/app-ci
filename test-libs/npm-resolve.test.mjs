// Tests for npm-resolve.mjs: the table lookups the hook makes, and each path form it refuses (app-ci v1.2).
// Run: node --test test-libs/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveNpm } from './npm-resolve.mjs';

const dir = 'file:///ci/.ci/npm/yjs/';
const table = (imports) => ({ yjs: { dir, imports }, '@a/b': { dir: 'file:///ci/.ci/npm/@a/b/', imports: { '@a/b': 'index.js', '@a/b/': '' } } });
const T = table({ yjs: 'dist/yjs.mjs', 'yjs/': '', 'yjs/src/': 'src' });

test('an exact entry answers its file', () => assert.equal(resolveNpm('yjs', T), dir + 'dist/yjs.mjs'));
test('a folder entry answers the longest prefix', () => {
  assert.equal(resolveNpm('yjs/src/index.js', T), dir + 'src/index.js');
  assert.equal(resolveNpm('yjs/package.json', T), dir + 'package.json');
});
test('a scoped package resolves under its own folder', () => assert.equal(resolveNpm('@a/b', T), 'file:///ci/.ci/npm/@a/b/index.js'));
test('a specifier no pinned package owns is not answered', () => {
  assert.equal(resolveNpm('lib0', T), null);
  assert.equal(resolveNpm('./x.js', T), null);
  assert.equal(resolveNpm('constructor', T), null);
});
test('a specifier the pinned package does not list fails by name', () => {
  assert.throws(() => resolveNpm('yjs/x', table({ yjs: 'dist/yjs.mjs' })), /yjs\/x is not an entry of the pinned yjs/);
});
test('refuses a scheme-qualified path', () => {
  assert.throws(() => resolveNpm('yjs', table({ yjs: 'file:///etc/passwd' })), /scheme-qualified/);
  assert.throws(() => resolveNpm('yjs', table({ yjs: 'https://evil.example/x.js' })), /scheme-qualified/);
});
test('refuses an absolute path', () => {
  assert.throws(() => resolveNpm('yjs', table({ yjs: '/etc/passwd' })), /absolute/);
  assert.throws(() => resolveNpm('yjs', table({ yjs: '\\etc\\passwd' })), /absolute/);
});
test('refuses a path that climbs with .., in the value or in the specifier', () => {
  assert.throws(() => resolveNpm('yjs', table({ yjs: '../../x.js' })), /climbs/);
  assert.throws(() => resolveNpm('yjs', table({ yjs: 'dist/%2e%2e/%2E%2E/x.js' })), /climbs/);
  assert.throws(() => resolveNpm('yjs/../../x.js', T), /climbs/);
});
test('refuses a URL that lands outside the package folder however it was spelled', () => {
  assert.throws(() => resolveNpm('yjs', table({ yjs: '//host/x.js' })), /absolute/);
  assert.throws(() => resolveNpm('yjs', { yjs: { dir, imports: { yjs: 'a/%2e./x.js' } } }), /outside the package folder|climbs/);
});
