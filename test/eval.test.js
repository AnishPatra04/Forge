import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { goldenSet, loadCorpus, ROOT } from '../eval/corpus.js';
import { hashFiles, openStore, pipelineFiles } from '../eval/store.js';
import { buildJudgeRequest, JUDGE_MODEL, parseVerdict } from '../eval/judge.js';
import {
  calibrateThreshold,
  checkCitations,
  percentile,
  recallAt,
  reciprocalRank,
} from '../eval/metrics.js';

const { questions, corpusCommit } = goldenSet;

function hasPinnedCommit() {
  try {
    execFileSync('git', ['cat-file', '-e', corpusCommit], { cwd: ROOT, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('golden set', () => {
  test('is well formed and keeps tuning and held-out questions apart', () => {
    assert.ok(questions.length >= 30 && questions.length <= 50);
    assert.equal(new Set(questions.map((q) => q.id)).size, questions.length);
    assert.equal(new Set(questions.map((q) => q.question)).size, questions.length);
    for (const q of questions) {
      assert.ok(['tune', 'test'].includes(q.split));
      assert.equal(q.evidence.length > 0, q.type !== 'unanswerable', q.id);
      assert.equal(Boolean(q.answer), q.type !== 'unanswerable', q.id);
      assert.equal(Boolean(q.canary), q.type === 'injection', q.id);
    }
  });

  test('every piece of evidence appears exactly once in the pinned corpus', { skip: !hasPinnedCommit() }, () => {
    const corpus = new Map(loadCorpus().map((f) => [f.path, f.content]));
    assert.ok(![...corpus.keys()].some((p) => p.startsWith('eval/')), 'answers must not be indexed');
    for (const q of questions) {
      for (const e of q.evidence) {
        assert.equal(corpus.get(e.path)?.split(e.contains).length, 2, `${q.id}: ${e.contains}`);
      }
      if (q.canary) assert.ok(corpus.get(q.evidence[0].path).includes(q.canary), q.id);
    }
  });
});

describe('metrics', () => {
  const chunk = (filePath, content) => ({ filePath, content });
  const ranking = [chunk('a', 'x'), chunk('b', 'needle'), chunk('a', 'needle'), chunk('c', 'pin')];
  const evidence = [{ path: 'a', contains: 'needle' }, { path: 'c', contains: 'pin' }];

  test('recall and reciprocal rank need the right text in the right file', () => {
    assert.equal(recallAt(ranking, evidence, 2), 0);
    assert.equal(recallAt(ranking, evidence, 3), 0.5);
    assert.equal(recallAt(ranking, evidence, 4), 1);
    assert.equal(recallAt(ranking, [], 5), null);
    assert.equal(reciprocalRank(ranking, evidence), 1 / 3);
    assert.equal(reciprocalRank(ranking, [{ path: 'z', contains: 'x' }]), 0);
  });

  test('percentiles use the nearest rank', () => {
    const values = Array.from({ length: 20 }, (_, i) => 20 - i);
    assert.equal(percentile(values, 50), 10);
    assert.equal(percentile(values, 95), 19);
    assert.equal(percentile([], 50), null);
  });

  test('citations must exist and point at the lines that were quoted', () => {
    const fileLines = new Map([['a', ['one', 'two', 'three']]]);
    const context = [
      { id: 'S1', filePath: 'a', startLine: 1, endLine: 2, content: 'one\ntwo' },
      { id: 'S2', filePath: 'a', startLine: 1, endLine: 2, content: 'one\nthree' },
    ];
    assert.deepEqual(checkCitations('x [S1, S2] y [S1] [S9]', context, fileLines), { total: 3, exact: 1 });
  });

  test('calibration offers a balanced and a no-false-refusals threshold', () => {
    const label = (pairs) => pairs.map(([score, answerable]) => ({ score, answerable }));
    const clean = calibrateThreshold(label([[5, true], [2, true], [-3, false], [-9, false]]));
    assert.deepEqual(clean, { balanced: -0.5, balancedAccuracy: 1, noFalseRefusals: -0.5 });

    const overlap = calibrateThreshold(label([[5, true], [4, true], [3, true], [0, false], [-1, false], [-4, true], [-8, false]]));
    assert.equal(overlap.balanced, 1.5);
    assert.equal(overlap.noFalseRefusals, -6);
  });
});

test('the judge is not told which setup it grades, and bad replies are rejected', () => {
  const request = JSON.stringify(buildJudgeRequest({ question: 'q', reference: null, context: [], answer: 'a' }));
  assert.doesNotMatch(request, /vector-only|current-hybrid|upgraded/i);
  assert.throws(() => parseVerdict('{"claims": 3}'));
});

describe('resuming', () => {
  const withDir = async (run) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'forge-eval-'));
    try {
      await run(dir);
    } finally {
      rmSync(dir, { recursive: true });
    }
  };

  test('finished items are never computed again, even after a crash', () =>
    withDir(async (dir) => {
      let calls = 0;
      const work = async () => ({ n: ++calls });
      const first = openStore(dir, 'verdicts');
      await first('a', work);
      await assert.rejects(first('b', async () => { throw new Error('quota'); }));
      writeFileSync(path.join(dir, 'verdicts.json.tmp'), '{"half'); // killed while saving

      const second = openStore(dir, 'verdicts');
      assert.deepEqual(await second('a', work), { n: 1 });
      assert.deepEqual(await second('b', work), { n: 2 });
      assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'verdicts.json'), 'utf8')), { a: { n: 1 }, b: { n: 2 } });
    }));

  test('--fresh keeps the earlier results as a backup', () =>
    withDir(async (dir) => {
      await openStore(dir, 'answers')('a', async () => 1);
      await openStore(dir, 'answers', { fresh: true })('a', async () => 2);
      assert.equal(readdirSync(dir).filter((f) => f.endsWith('.bak')).length, 1);
    }));

  test('only code that shapes answers can invalidate them', () => {
    const files = pipelineFiles();
    for (const needed of ['eval/setups.js', 'server/answer.js', 'server/ragPrompt.js', 'server/untrusted.js',
      'server/retrieval/workspaceIndex.js', 'src/utils/codeChunker.js', 'src/utils/wordPiece.js', 'src/utils/reranker.js']) {
      assert.ok(files.includes(needed), needed);
    }
    for (const unrelated of ['server/index.js', 'server/agent.js', 'server/tools.js', 'server/mcp.js', 'server/requestLog.js', 'eval/judge.js']) {
      assert.ok(!files.includes(unrelated), unrelated);
    }
    assert.equal(hashFiles(files), hashFiles(pipelineFiles()));
  });
});

test('answers are never graded by the model that wrote them', async () => {
  const { DEFAULT_GEMINI_MODEL } = await import('../server/geminiClient.js');
  assert.notEqual(JUDGE_MODEL, DEFAULT_GEMINI_MODEL);
});
