import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  chunkFile,
  DEFAULT_MAX_TOKENS,
  MODEL_TOKEN_LIMIT,
} from '../src/utils/codeChunker.js';
import { countTokens } from '../src/utils/wordPiece.js';
import { extractSymbolChunks } from '../src/utils/symbolChunks.js';
import { makeFile } from './helpers.js';

const ROOT = path.join(import.meta.dirname, '..');
const forgeSources = ['src', 'server']
  .flatMap((dir) =>
    readdirSync(path.join(ROOT, dir), { recursive: true }).map((f) => path.join(dir, f))
  )
  .concat('README.md', 'package.json', 'index.html')
  .filter((f) => !f.endsWith('bertVocabulary.js')) // one 250 KB line of data
  .filter((f) => /\.(jsx?|css|md|json|html)$/.test(f))
  .map((f) => makeFile(f.replaceAll('\\', '/'), readFileSync(path.join(ROOT, f), 'utf8')));

function assertSound(file) {
  const lines = file.content.split('\n');
  const chunks = chunkFile(file);
  const covered = new Set();
  const ids = new Set();
  for (const c of chunks) {
    const cited =
      c.startColumn === undefined
        ? lines.slice(c.startLine - 1, c.endLine).join('\n')
        : lines[c.startLine - 1].slice(c.startColumn, c.endColumn);
    assert.equal(c.content, cited, `${c.chunkId} does not match its cited lines`);
    assert.ok(
      countTokens(c.searchText) <= DEFAULT_MAX_TOKENS,
      `${c.chunkId} is over the token cap`
    );
    assert.ok(!ids.has(c.chunkId), `duplicate chunk id ${c.chunkId}`);
    ids.add(c.chunkId);
    for (let ln = c.startLine; ln <= c.endLine; ln++) covered.add(ln);
  }
  lines.forEach((line, i) => {
    assert.ok(!line.trim() || covered.has(i + 1), `${file.path}:${i + 1} is in no chunk`);
  });
  return chunks;
}

const names = (chunks) => chunks.map((c) => `${c.symbolName}:${c.startLine}-${c.endLine}`);

describe('chunker guarantees', () => {
  test("hold for every file in Forge's own source", () => {
    assert.ok(forgeSources.length > 40);
    for (const file of forgeSources) assertSound(file);
  });

  test('the cap leaves room for a question inside the 512-token window', () => {
    assert.ok(DEFAULT_MAX_TOKENS + 60 <= MODEL_TOKEN_LIMIT);
  });

  test('module code split by functions gives separate contiguous chunks', () => {
    const file = makeFile(
      'a.js',
      'const first = 1;\n\nfunction one() {\n  return first;\n}\n\nconst second = 2;\n\nfunction two() {\n  return second;\n}\n\nexport const last = 3;\n'
    );
    assert.deepEqual(names(assertSound(file)), [
      'module:1-1', 'one:3-5', 'module:7-7', 'two:9-11', 'module:13-13',
    ]);
  });

  test('anonymous callbacks are indexed (embeddingWorker.js lost 122 lines before)', () => {
    const worker = forgeSources.find((f) => f.path.endsWith('embeddingWorker.js'));
    const text = assertSound(worker).map((c) => c.content).join('\n');
    assert.match(text, /type === 'EMBED_QUERY'/);
    assert.match(text, /type: 'CANCELLED'/);
  });
});

describe('token cap', () => {
  test('a function larger than the window is split without losing its end', () => {
    const body = Array.from({ length: 300 }, (_, i) => `  call(${i}, { a: [${i}] });`).join('\n');
    const chunks = assertSound(makeFile('big.js', `function big() {\n${body}\n  return "tail";\n}\n`));
    assert.ok(chunks.length > 3);
    assert.ok(chunks.every((c) => c.symbolName === 'big'));
    assert.match(chunks.at(-1).content, /"tail"/);
  });

  test('a single huge line is split by column and nothing is lost', () => {
    const line = `const data = [${Array.from({ length: 3000 }, (_, i) => i).join(',')}];`;
    const chunks = assertSound(makeFile('min.js', `// header\n${line}\nexport { data };`));
    const parts = chunks.filter((c) => c.startColumn !== undefined);
    assert.equal(parts.map((c) => c.content).join(''), line);
  });

  test('a 500 KB single-line file is chunked quickly', () => {
    const file = makeFile('data.json', JSON.stringify(Array.from({ length: 60_000 }, (_, i) => `k${i}`)));
    assert.ok(file.content.length > 450_000);
    const startedAt = performance.now();
    const chunks = chunkFile(file);
    assert.ok(performance.now() - startedAt < 5000, 'splitting must not be quadratic');
    assert.equal(chunks.map((c) => c.content).join(''), file.content);
  });

  test('a caller cannot raise the cap above what the model reads', () => {
    const file = makeFile('x.css', Array.from({ length: 400 }, () => 'a { b: c; }').join('\n'));
    for (const c of chunkFile(file, { maxTokens: 99999 })) {
      assert.ok(countTokens(c.searchText) <= MODEL_TOKEN_LIMIT - 2);
    }
  });
});

describe('exact token counts', () => {
  // Expected values were recorded from the real all-MiniLM-L6-v2 tokenizer
  test('match the real tokenizer on code, symbols and other scripts', () => {
    for (const [text, expected] of [
      ['const posSource = kRepulsion', 12],
      ['日本語のコメント mixed', 9],
      ['→ ═══ ✓ “q” café naïve İstanbul', 9],
      ['한국어 텍스트', 15],
      ['a\u0000b\ufeffc\u200bd', 2],
      ['x'.repeat(101), 1],
    ]) {
      assert.equal(countTokens(text), expected, text);
    }
  });

  test('regression: the ProjectGraphView chunk that reached 523 tokens is now split', () => {
    // 521 tokens plus [CLS] and [SEP]. The old estimate for this text was 439.
    const text = readFileSync(path.join(import.meta.dirname, 'fixtures/dense-chunk.txt'), 'utf8')
      .replaceAll('\r\n', '\n');
    assert.equal(countTokens(text), 521);

    const body = text.split('\n').slice(1).join('\n');
    const chunks = assertSound(makeFile('views/ProjectGraphView.jsx', `function ProjectGraphView() {\n${body}\n}\n`));
    assert.ok(chunks.length >= 2);
  });
});

describe('structure', () => {
  test('doc comments stay with the function they describe', () => {
    const file = makeFile('d.js', 'const a = 1;\n\n/**\n * Adds.\n */\nfunction add() {}\n');
    assert.deepEqual(names(assertSound(file)), ['module:1-1', 'add:3-6']);
  });

  test('comments inside Markdown code fences are not headings', () => {
    const md = '# Setup\ntext\n```bash\n# install deps\nnpm i\n```\n## Next\nmore\n';
    assert.deepEqual(names(assertSound(makeFile('a.md', md))), ['Setup:1-6', 'Next:7-8']);
  });

  test('Python: decorators, methods, multi-line signatures and docstrings', () => {
    const py = [
      'import os', 'class A:', '    """Doc', 'def not_code():', '    """', '    def m1(self):',
      '        return 1', '    def m2(', '        self,', '    ):', '        return 2',
      '@decorator', 'def f():', '    pass', '',
    ].join('\n');
    assert.deepEqual(names(assertSound(makeFile('a.py', py))), [
      'module:1-1', 'A:2-5', 'm1:6-7', 'm2:8-11', 'f:12-14',
    ]);
  });

  test('Java: methods are found, calls are not', () => {
    const java = [
      'package x;', 'public class Svc {', '  @Override', '  public Map<String, Integer> load(int id) {',
      '    if (id > 0) {', '      return build("}");', '    }', '    return null;', '  }', '}', '',
    ].join('\n');
    assert.deepEqual(names(assertSound(makeFile('Svc.java', java))), [
      'module:1-1', 'Svc:2-2', 'load:3-10',
    ]);
  });

  test('empty and whitespace-only files give no chunks', () => {
    assert.deepEqual(chunkFile(makeFile('e.js', '')), []);
    assert.deepEqual(chunkFile(makeFile('e.js', '\n  \n')), []);
  });
});

test('symbol extraction for test and interview generation still lists nested functions', () => {
  const file = makeFile('n.js', 'function outer() {\n  function inner() {\n    return 1;\n  }\n  return inner;\n}\n');
  assert.deepEqual(names(extractSymbolChunks(file)), ['outer:1-6', 'inner:2-4']);
});
