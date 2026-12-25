import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createRepositoryWorkspace } from '../server/mcp.js';
import { loadRepository } from '../server/retrieval/loadRepository.js';
import { createWorkspaceStore } from '../server/retrieval/workspaceIndex.js';
import { createFakeModels, createMemoryCache } from './helpers.js';

const SERVER = path.join(import.meta.dirname, '../server/mcp.js');
let root;
let outside;

const put = (relative, content) => {
  mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
  writeFileSync(path.join(root, relative), content);
};
const loadedPaths = () => loadRepository(root).files.map((f) => f.path);

before(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'forge-mcp-'));
  outside = mkdtempSync(path.join(os.tmpdir(), 'forge-outside-'));
  writeFileSync(path.join(outside, 'leak.js'), 'const outsideSecret = 1;');
  put('src/retry.js', 'export function retryRequest(fn) {\n  return backoff(fn, 3);\n}\n');
  put('README.md', '# Demo\nRequests are retried.\n');
  put('.env', 'KEY=1');
  put('.gitignore', 'private.js\n');
  put('private.js', 'const ignoredByGit = 1;');
  put('config/credentials.json', '{"token":"x"}');
  put('node_modules/dep/index.js', 'const dependency = 1;');
  put('min.js', `var a=${'1+'.repeat(15000)}1;`);
  try {
    symlinkSync(path.join(outside, 'leak.js'), path.join(root, 'src/link.js'));
    symlinkSync(outside, path.join(root, 'linked'), 'dir');
  } catch {
    // Creating links needs extra rights on Windows; the other checks still apply
  }
});
after(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('repository loading', () => {
  test('a plain folder: no secrets, dependencies, minified files or links', () => {
    assert.deepEqual(loadedPaths(), ['README.md', 'private.js', 'src/retry.js']);
  });

  test('a git repository also leaves out what git ignores', () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    assert.deepEqual(loadedPaths(), ['README.md', 'src/retry.js']);
  });
});

test('edits on disk are picked up, at most once per rescan interval', () => {
  let time = 0;
  const store = createWorkspaceStore({ models: createFakeModels(), cache: createMemoryCache() });
  const getWorkspace = createRepositoryWorkspace({ root, store, now: () => time });
  const first = getWorkspace();
  put('src/added.js', 'export const added = 1;\n');
  time = 5_000;
  assert.equal(getWorkspace(), first);
  time = 20_000;
  assert.ok(getWorkspace().files.some((f) => f.path === 'src/added.js'));
  rmSync(path.join(root, 'src/added.js'));
});

describe('over stdio, with the official MCP client', () => {
  let client;
  before(async () => {
    client = new Client({ name: 'forge-test', version: '1.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [SERVER, root],
        env: { ...process.env, FORGE_LEXICAL_ONLY: '1' },
        stderr: 'ignore',
      })
    );
  });
  after(() => client.close());
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    return { ...result, text: result.content?.map((c) => c.text).join('\n') };
  };

  test('lists four read-only tools with strict schemas', async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['find_symbol', 'list_files', 'read_span', 'search_code']);
    for (const tool of tools) {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.inputSchema.additionalProperties, false);
    }
  });

  test('answers every tool with delimited content', async () => {
    const search = await call('search_code', { query: 'retry request' });
    assert.ok(!search.isError);
    assert.match(search.text, /<<<BEGIN UNTRUSTED SOURCE [0-9a-f]{24} src\/retry\.js:1-3/);
    assert.match((await call('read_span', { path: 'src/retry.js', startLine: 2, endLine: 2 })).text, /return backoff\(fn, 3\);/);
    assert.match((await call('find_symbol', { name: 'retryRequest' })).text, /"startLine":1/);
    assert.match((await call('list_files', {})).text, /"total":2/);
  });

  test('refuses bad arguments, unknown tools and paths outside the repository', async () => {
    const refused = async (name, args) => {
      try {
        return (await call(name, args)).isError === true;
      } catch {
        return true; // a protocol-level error is a refusal too
      }
    };
    assert.ok(await refused('read_span', { path: 'src/retry.js', startLine: 1, endLine: 5000 }));
    assert.ok(await refused('search_code', { query: 'x', extra: true }));
    assert.ok(await refused('write_file', { path: 'x' }));
    assert.ok(await refused('read_span', { path: path.join(outside, 'leak.js'), startLine: 1, endLine: 1 }));
    assert.ok(await refused('read_span', { path: '.env', startLine: 1, endLine: 1 }));
  });

  test('writes nothing but protocol messages to stdout', async () => {
    const child = spawn(process.execPath, [SERVER, root], {
      env: { ...process.env, FORGE_LEXICAL_ONLY: '1' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    // An older client's handshake, which must keep working
    send({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '1' } },
    });
    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/call', params: { name: 'search_code', arguments: { query: 'retry' } } });
    while (!out.includes('"id":2') && child.exitCode === null) await new Promise((r) => setTimeout(r, 20));
    child.stdin.end();
    await once(child, 'close');
    const messages = out.trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(messages.every((m) => m.jsonrpc === '2.0'));
    assert.match(messages.find((m) => m.id === 2).result.content[0].text, /src\/retry\.js/);
  });

  test('changes nothing in the repository', async () => {
    const snapshot = () =>
      readdirSync(path.join(root, 'src')).map((f) => {
        const full = path.join(root, 'src', f);
        return [f, statSync(full).mtimeMs, readFileSync(full, 'utf8')];
      });
    const before = snapshot();
    await call('search_code', { query: 'retry' });
    await call('list_files', {});
    assert.deepEqual(snapshot(), before);
  });
});
