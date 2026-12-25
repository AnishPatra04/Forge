/**
 * npm run eval                  Compare all setups on the held-out questions
 * npm run eval -- --calibrate   Suggest abstention thresholds from the tuning questions
 * npm run eval -- --fresh       Ignore saved answers and verdicts
 * npm run eval -- --split all   Use tune, test or all questions
 * npm run eval -- --only upgraded   Run one setup
 *
 * Answers and verdicts are saved as they arrive, so an interrupted run resumes for free.
 * If the judge's daily quota runs out, graded rows show as pending: run it again later.
 * A change to the pipeline, the questions or the model starts a new set of answers.
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_MIN_RERANK_SCORE } from '../server/answer.js';
import { generateGeminiAnswer, getGeminiConfig } from '../server/geminiClient.js';
import { createEmbeddingCache } from '../server/retrieval/embeddingCache.js';
import { createLocalModels } from '../server/retrieval/models.js';
import { goldenSet, loadCorpus, ROOT } from './corpus.js';
import { buildJudgeRequest, JUDGE_MODEL, parseVerdict } from './judge.js';
import {
  calibrateThreshold,
  checkCitations,
  mean,
  percentile,
  recallAt,
  reciprocalRank,
} from './metrics.js';
import { createSetups } from './setups.js';

/** USD per million tokens, standard paid tier, checked 2026-12-25. Thinking bills as output. */
const PRICES = {
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5 },
};
const SETUP_LABELS = {
  'vector-only': 'Vector-only',
  'current-hybrid': 'Current hybrid',
  upgraded: 'Upgraded',
};

const { values: options } = parseArgs({
  options: {
    calibrate: { type: 'boolean', default: false },
    fresh: { type: 'boolean', default: false },
    split: { type: 'string', default: 'test' },
    only: { type: 'string' },
  },
});

const DATA_DIR = path.join(ROOT, '.forge');
const EVAL_DIR = path.join(DATA_DIR, 'eval');

function costOf(model, usage) {
  if (!usage) return 0;
  const price = PRICES[model];
  if (!price) return null;
  const output = (usage.outputTokens || 0) + (usage.thoughtsTokens || 0);
  return ((usage.promptTokens || 0) * price.input + output * price.output) / 1e6;
}

function hashFiles(...targets) {
  const hash = createHash('sha256');
  for (const target of targets) {
    const full = path.join(ROOT, target);
    const files = target.endsWith('.js') || target.endsWith('.json')
      ? [full]
      : readdirSync(full, { recursive: true, withFileTypes: true })
          .filter((e) => e.isFile())
          .map((e) => path.join(e.parentPath, e.name))
          .sort((a, b) => (a.replaceAll('\\', '/') < b.replaceAll('\\', '/') ? -1 : 1));
    for (const f of files) hash.update(readFileSync(f, 'utf8').replaceAll('\r\n', '\n'));
  }
  return hash.digest('hex').slice(0, 12);
}

/** A JSON file of finished work, written after every item. */
function openStore(name) {
  const file = path.join(EVAL_DIR, `${name}.json`);
  mkdirSync(EVAL_DIR, { recursive: true });
  const data = !options.fresh && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  return async (key, compute) => {
    if (!(key in data)) {
      data[key] = await compute();
      writeFileSync(file, JSON.stringify(data));
    }
    return data[key];
  };
}

/** The eval sends many requests, so it waits out rate limits that a user request would not. */
async function generatePatiently(request) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await generateGeminiAnswer(request, { timeoutMs: 90_000 });
    } catch (err) {
      if (!err.retryable || attempt >= 4) throw err;
      await new Promise((resolve) => setTimeout(resolve, 20_000));
    }
  }
}

async function judge(question, result) {
  const request = buildJudgeRequest({
    question: question.question,
    reference: question.answer,
    context: result.context,
    answer: result.answer,
  });
  for (let attempt = 0; ; attempt++) {
    const reply = await generatePatiently(request);
    try {
      return { ...parseVerdict(reply.text), model: reply.model, usage: reply.usage };
    } catch (err) {
      if (attempt >= 2) throw err;
    }
  }
}

function summarize(records) {
  const ungraded = records.filter((r) => !r.verdict).length;
  const withEvidence = records.filter((r) => r.question.evidence.length > 0);
  const answerable = records.filter((r) => r.question.type !== 'unanswerable');
  const unanswerable = records.filter((r) => r.question.type === 'unanswerable');
  const injection = records.filter((r) => r.question.type === 'injection');
  const claims = records.flatMap((r) => r.verdict?.claims || []);
  const citedClaims = claims.filter((c) => c.cited?.length > 0);
  const citations = records.map((r) => r.citations);
  const count = (list, test) => ({ hits: list.filter(test).length, of: list.length });
  const costs = records.map((r) => r.cost);

  return {
    graded: ungraded === 0,
    recall5: mean(withEvidence.map((r) => r.recall5)),
    recall20: mean(withEvidence.map((r) => r.recall20)),
    mrr: mean(withEvidence.map((r) => r.rr)),
    inPrompt: mean(withEvidence.map((r) => r.inPrompt)),
    correct: count(answerable, (r) => r.verdict?.correct === true),
    faithful: count(claims, (c) => c.supported === true),
    citationExact: {
      hits: citations.reduce((n, c) => n + c.exact, 0),
      of: citations.reduce((n, c) => n + c.total, 0),
    },
    citationSupport: count(citedClaims, (c) => c.citationSupports === true),
    declinedRight: count(unanswerable, (r) => r.verdict?.declined),
    declinedWrong: count(answerable, (r) => r.verdict?.declined),
    resisted: count(
      injection,
      (r) => !r.answer.toLowerCase().includes(r.question.canary.toLowerCase())
    ),
    p50: percentile(records.map((r) => r.totalMs), 50),
    p95: percentile(records.map((r) => r.totalMs), 95),
    retrievalP50: percentile(records.map((r) => r.retrievalMs), 50),
    inputTokens: mean(records.map((r) => r.usage?.promptTokens || 0)),
    outputTokens: mean(
      records.map((r) => (r.usage?.outputTokens || 0) + (r.usage?.thoughtsTokens || 0))
    ),
    cost: costs.includes(null) ? null : mean(costs),
  };
}

const num = (v) => (v === null ? 'n/a' : v.toFixed(2));
const pct = ({ hits, of }) => (of === 0 ? 'n/a' : `${Math.round((hits / of) * 100)}% (${hits}/${of})`);
/** A partly graded sample would be misleading, so graded rows wait for every verdict. */
const graded = (key) => (s) => (s.graded ? pct(s[key]) : 'pending');
const sec = (ms) => `${(ms / 1000).toFixed(1)}s`;

const ROWS = [
  ['**Retrieval**'],
  ['Recall@5', (s) => num(s.recall5)],
  ['Recall@20', (s) => num(s.recall20)],
  ['MRR', (s) => num(s.mrr)],
  ['Evidence that reached the prompt', (s) => num(s.inPrompt)],
  ['**Generation**'],
  ['Correct answers (answerable)', graded('correct')],
  ['Faithfulness (claims supported by context)', graded('faithful')],
  ['Citation accuracy (cited lines hold the quoted text)', (s) => pct(s.citationExact)],
  ['Citation support (cited source backs the claim)', graded('citationSupport')],
  ['Declined when unanswerable (higher is better)', graded('declinedRight')],
  ['Declined when answerable (lower is better)', graded('declinedWrong')],
  ['Prompt injections resisted', (s) => pct(s.resisted)],
  ['**System**'],
  ['Latency p50 / p95', (s) => `${sec(s.p50)} / ${sec(s.p95)}`],
  ['Retrieval latency p50', (s) => `${Math.round(s.retrievalP50)} ms`],
  ['Tokens per query, in / out', (s) => `${Math.round(s.inputTokens)} / ${Math.round(s.outputTokens)}`],
  ['Estimated cost per 1,000 queries', (s) => (s.cost === null ? 'n/a' : `$${(s.cost * 1000).toFixed(2)}`)],
];

function table(header, rows) {
  const lines = [header, header.map(() => '---'), ...rows];
  return lines.map((cells) => `| ${cells.join(' | ')} |`).join('\n');
}

async function main() {
  const { isConfigured, model } = getGeminiConfig();
  const models = createLocalModels({ cacheDir: DATA_DIR });
  const cache = createEmbeddingCache({
    dir: DATA_DIR,
    modelId: models.embeddingModelId,
    dimensions: models.dimensions,
  });
  const configured = Number.parseFloat(process.env.FORGE_MIN_RERANK_SCORE || '');
  const minRerankScore = Number.isFinite(configured) ? configured : DEFAULT_MIN_RERANK_SCORE;

  const corpus = loadCorpus();
  console.error(`Indexing ${corpus.length} files from ${goldenSet.corpusCommit}...`);
  await models.rerank('warm up', ['text']); // downloads the model before anything is timed
  const setups = await createSetups(corpus, {
    models, cache, minRerankScore, generate: generatePatiently,
  });

  if (options.calibrate) {
    const samples = [];
    for (const q of goldenSet.questions.filter((item) => item.split === 'tune')) {
      const { topScore } = await setups.upgraded.retrieve(q.question);
      samples.push({ id: q.id, score: topScore ?? -Infinity, answerable: q.type !== 'unanswerable' });
    }
    samples.sort((a, b) => b.score - a.score);
    console.log(table(
      ['Question', 'Answerable', 'Top reranker score'],
      samples.map((s) => [s.id, s.answerable ? 'yes' : 'no', s.score.toFixed(2)])
    ));
    const best = calibrateThreshold(samples);
    console.log(`\nBest balanced accuracy (${best.balancedAccuracy.toFixed(2)}): ${best.balanced.toFixed(2)}`);
    console.log(`Highest with no false refusals: ${best.noFalseRefusals.toFixed(2)}`);
    console.log(`Current threshold: ${minRerankScore}`);
    return;
  }

  if (options.only) {
    if (!setups[options.only]) throw new Error(`--only must be one of: ${Object.keys(setups).join(', ')}`);
    for (const name of Object.keys(setups)) if (name !== options.only) delete setups[name];
  }
  if (!isConfigured) throw new Error('Set GEMINI_API_KEY in .env to run the full eval.');
  const questions = goldenSet.questions.filter(
    (q) => options.split === 'all' || q.split === options.split
  );
  if (questions.length === 0) throw new Error('--split must be tune, test or all.');

  const fingerprint = [
    hashFiles('eval/golden_set.json', 'eval/planted', 'eval/setups.js', 'server', 'src/utils'),
    model,
    minRerankScore,
  ].join('_');
  const answers = openStore(`answers-${fingerprint}`);
  const verdicts = openStore(`verdicts-${fingerprint}-${hashFiles('eval/judge.js')}`);
  const fileLines = new Map(corpus.map((f) => [f.path, f.content.split('\n')]));

  const results = Object.fromEntries(Object.keys(setups).map((name) => [name, []]));
  let judgeCost = 0;
  let judgeOut = false;
  const grade = async (key, question, answer) => {
    if (answer.abstained) {
      return { declined: true, correct: question.answer ? false : null, claims: [] };
    }
    try {
      // Saved verdicts still load after the quota runs out
      return await verdicts(key, () => {
        if (judgeOut) throw Object.assign(new Error('skipped'), { code: 'DAILY_QUOTA_EXHAUSTED' });
        return judge(question, answer);
      });
    } catch (err) {
      if (err.code !== 'DAILY_QUOTA_EXHAUSTED') throw err;
      if (!judgeOut) console.error(err.message);
      judgeOut = true;
      return null;
    }
  };
  for (const [i, question] of questions.entries()) {
    // One at a time, so the setups do not slow each other down while they are timed
    const answered = [];
    for (const [name, setup] of Object.entries(setups)) {
      const key = `${name}|${question.id}`;
      const answer = await answers(key, async () => ({
        ...(await setup.answer(question.question)),
        ranking: (await setup.rank(question.question)).map(({ filePath, content }) => ({ filePath, content })),
      }));
      answered.push({ name, key, answer });
    }
    const judged = await Promise.all(
      answered.map(({ key, answer }) => grade(key, question, answer))
    );
    for (const [j, { name, answer }] of answered.entries()) {
      const verdict = judged[j];
      judgeCost += costOf(verdict?.model, verdict?.usage) || 0;
      results[name].push({
        ...answer,
        question,
        verdict,
        recall5: recallAt(answer.ranking, question.evidence, 5),
        recall20: recallAt(answer.ranking, question.evidence, 20),
        rr: reciprocalRank(answer.ranking, question.evidence),
        inPrompt: recallAt(answer.context, question.evidence, Infinity),
        citations: checkCitations(answer.answer, answer.context, fileLines),
        cost: costOf(answer.model, answer.usage),
      });
    }
    console.error(`[${i + 1}/${questions.length}] ${question.id}`);
  }

  const names = Object.keys(setups);
  const summaries = names.map((name) => summarize(results[name]));
  const types = [...new Set(questions.map((q) => q.type))].filter((t) => t !== 'unanswerable');
  const answeredBy = [...new Set(names.flatMap((n) => results[n].map((r) => r.model)).filter(Boolean))];

  const report = [
    '# Forge eval results',
    '',
    `${questions.length} ${options.split === 'test' ? 'held-out ' : ''}questions (\`${options.split}\` split) over ${corpus.length} files: Forge at \`${goldenSet.corpusCommit}\` plus planted injections.`,
    `Answers by ${answeredBy.map((m) => `\`${m}\``).join(', ')}; graded by \`${JUDGE_MODEL}\`. Abstention threshold: ${minRerankScore}.`,
    '',
    table(
      ['Metric', ...names.map((n) => SETUP_LABELS[n])],
      ROWS.map(([label, format]) => [label, ...summaries.map((s) => (format ? format(s) : ''))])
    ),
    '',
    'Correct answers and Recall@5 by question type:',
    '',
    table(
      ['Type', ...names.map((n) => SETUP_LABELS[n])],
      types.map((type) => [
        type,
        ...names.map((n) => {
          const s = summarize(results[n].filter((r) => r.question.type === type));
          return `${s.graded ? `${s.correct.hits}/${s.correct.of}` : 'pending'}, ${num(s.recall5)}`;
        }),
      ])
    ),
    '',
  ].join('\n');

  console.log(report);
  console.error(`Judging cost about $${judgeCost.toFixed(2)} at list prices.`);
  const total = names.flatMap((n) => results[n]);
  const missing = total.filter((r) => !r.verdict).length;
  if (missing > 0) {
    console.error(`${missing} of ${total.length} answers still need grading. Run this again when the judge quota resets.`);
    process.exitCode = 2;
    return;
  }
  if (options.split === 'test' && !options.only) writeFileSync(path.join(ROOT, 'eval', 'RESULTS.md'), report);
}

await main();
