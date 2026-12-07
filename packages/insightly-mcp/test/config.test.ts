import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { ConfigError, DEFAULT_API_BASE, resolveBaseUrl, validateBaseUrl } from '../src/config.js';
import { InsightlyClient } from '../src/client.js';

test('default is the direct Render URL', () => {
  assert.equal(DEFAULT_API_BASE, 'https://insightly-5iyw.onrender.com');
  assert.deepEqual(resolveBaseUrl({}), { url: DEFAULT_API_BASE, from: 'default' });
  assert.deepEqual(resolveBaseUrl({ INSIGHTLY_API_BASE_URL: '   ', INSIGHTLY_API_BASE: '' }), { url: DEFAULT_API_BASE, from: 'default' });
});

test('INSIGHTLY_API_BASE_URL overrides; legacy INSIGHTLY_API_BASE still works; new name wins', () => {
  assert.deepEqual(resolveBaseUrl({ INSIGHTLY_API_BASE_URL: 'https://api.example.com/' }), { url: 'https://api.example.com', from: 'INSIGHTLY_API_BASE_URL' });
  assert.deepEqual(resolveBaseUrl({ INSIGHTLY_API_BASE: 'http://127.0.0.1:8787' }), { url: 'http://127.0.0.1:8787', from: 'INSIGHTLY_API_BASE' });
  assert.equal(resolveBaseUrl({ INSIGHTLY_API_BASE_URL: 'https://a.example', INSIGHTLY_API_BASE: 'https://b.example' }).url, 'https://a.example');
});

test('https is accepted anywhere; http only for localhost', () => {
  for (const ok of ['https://insightly.top', 'https://x.example.com:8443/api', 'http://localhost:3000', 'http://127.0.0.1:8787', 'http://127.1.2.3', 'http://[::1]:9000', 'http://api.localhost:8080', 'HTTP://LOCALHOST:1']) {
    assert.doesNotThrow(() => validateBaseUrl(ok), ok);
  }
  for (const bad of ['http://insightly-5iyw.onrender.com', 'http://example.com', 'http://127.0.0.1.evil.com', 'http://localhost.evil.com', 'http://10.0.0.5', 'http://0.0.0.0:80', 'ftp://example.com', 'file:///etc/passwd', 'javascript:alert(1)', 'not a url', '', '//example.com']) {
    assert.throws(() => validateBaseUrl(bad), ConfigError, bad);
  }
});

test('credentials, query strings and fragments are rejected; trailing slashes and path prefixes normalised', () => {
  assert.throws(() => validateBaseUrl('https://user:pw@example.com'), /credentials/);
  assert.throws(() => validateBaseUrl('https://user@example.com'), /credentials/);
  assert.throws(() => validateBaseUrl('https://example.com/?x=1'), /query/);
  assert.throws(() => validateBaseUrl('https://example.com/#f'), /query string or fragment/);
  assert.equal(validateBaseUrl('https://Example.com///'), 'https://example.com');
  assert.equal(validateBaseUrl('https://example.com/prefix/'), 'https://example.com/prefix');
});

test('error messages name the variable and never echo more than 80 chars', () => {
  assert.throws(() => resolveBaseUrl({ INSIGHTLY_API_BASE_URL: 'http://example.com' }), /INSIGHTLY_API_BASE_URL must use https/);
  assert.throws(() => resolveBaseUrl({ INSIGHTLY_API_BASE: 'x'.repeat(500) }), (e: Error) => e.message.length < 160);
});

test('the client validates too (programmatic use)', () => {
  assert.throws(() => new InsightlyClient({ baseUrl: 'http://example.com' }), ConfigError);
  assert.equal(new InsightlyClient({ baseUrl: 'http://127.0.0.1:1/' }).baseUrl, 'http://127.0.0.1:1');
  assert.equal(new InsightlyClient().baseUrl, DEFAULT_API_BASE);
});

test('CLI: an invalid INSIGHTLY_API_BASE_URL exits 2 before touching the network; a valid one is logged', () => {
  const run = (env: Record<string, string>) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', '--help'], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000 });
  // --help exits before config; use a stdin-closed stdio run for the real path
  const stdio = (env: Record<string, string>) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts'], { env: { ...process.env, INSIGHTLY_MCP_CACHE_DIR: 'off', ...env }, encoding: 'utf8', input: '', timeout: 20000 });
  const bad = stdio({ INSIGHTLY_API_BASE_URL: 'http://evil.example.com' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /configuration error: INSIGHTLY_API_BASE_URL must use https/);
  const good = stdio({ INSIGHTLY_API_BASE_URL: 'http://127.0.0.1:9' });
  assert.match(good.stderr, /backend=http:\/\/127\.0\.0\.1:9 \(from INSIGHTLY_API_BASE_URL\)/);
  assert.match(run({}).stderr, /INSIGHTLY_API_BASE_URL/);
});
