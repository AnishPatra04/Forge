# FORGE

**Ask questions about a codebase and get answers you can check.**

Forge indexes a repository, retrieves the code that matters, and answers with citations to exact lines. When the code does not contain the answer, it says so instead of guessing. The same index is available to other AI tools through a read-only MCP server.

[![License](https://img.shields.io/badge/License-MIT-slate)](LICENSE)

## What it does

- **Grounded assistant:** hybrid search, reranking, answers cited as `file:start-end`, and explicit abstention.
- **Agent endpoint:** a bounded tool-calling loop for questions that need several lookups.
- **MCP server:** four read-only tools for any MCP client.
- **Code review and change impact:** model findings are checked against the real files, and invented paths are dropped.
- **Architecture view, dependency graph, test case and interview question generators:** computed locally, without an LLM.
- **Evals:** 48 questions comparing three retrieval setups, including the code as it was before the upgrade.

Import files, a folder or a public GitHub repository. Supported: JS, JSX, TS, TSX, Python, Java, HTML, CSS, JSON and Markdown.

## Architecture

```mermaid
flowchart LR
    subgraph Browser
        UI[React app]
        IDB[(IndexedDB<br/>files and vectors)]
        UI --- IDB
    end

    subgraph Server["Server code (Express on 127.0.0.1; the MCP server runs separately)"]
        IDX[Workspace index<br/>in memory]
        ANS[Assistant<br/>answer.js]
        AGT[Agent loop<br/>agent.js]
        TOOLS[Read-only tools<br/>tools.js]
        LOG[(requests.jsonl)]
    end

    MCPC[MCP client] -->|stdio| MCP[MCP server<br/>mcp.js]
    REPO[(Repository<br/>on disk)] --> MCP
    MCP --> TOOLS

    UI -->|PUT /api/workspace| IDX
    UI -->|/api/assistant/ask| ANS
    API[API caller] -->|/api/agent/ask| AGT
    AGT --> TOOLS
    ANS --> IDX
    TOOLS --> IDX
    ANS --> G[Gemini API]
    AGT --> G
    ANS --> LOG
    AGT --> LOG
```

How one assistant question is answered:

```mermaid
flowchart TD
    Q[Question] --> B[BM25] & V[Vector search]
    B --> F[Reciprocal Rank Fusion]
    V --> F
    F -->|top 30| R[Cross-encoder reranker]
    R -->|top 5| T{Best score<br/>above threshold?}
    T -->|no| A[Abstain, no LLM call]
    T -->|yes| L[Gemini, with sources<br/>marked as untrusted data]
    L -->|says it cannot answer| A2[Abstain]
    L --> C[Check every citation<br/>against the indexed file]
    C --> OUT[Answer]
```

### Where your code goes

- The browser keeps imported files in IndexedDB and sends them to the Express server on your own machine.
- The server holds source in memory only. It writes vectors, model files and request logs to `.forge/`, which git ignores.
- Embedding and reranking run locally. **Retrieved snippets are sent to Google's Gemini API** when you ask a question or run a review.
- The MCP server never calls Gemini. The MCP client you connect sees what its tools return.

## Getting started

You need Node.js 22 or newer.

```bash
git clone https://github.com/AnishPatra04/Forge.git
cd Forge
npm install
cp .env.example .env    # then add your GEMINI_API_KEY
```

Run these in two terminals, then open http://localhost:5173:

```bash
npm run server
npm run dev
```

The first question downloads two small models (about 80 MB) from Hugging Face. Until they are ready, search falls back to keywords and the answer is labelled that way.

| Command | What it does |
|---|---|
| `npm test` | Offline tests; no key or models needed |
| `npm run test:live` | Checks the real models, with one small Gemini call |
| `npm run eval` | Compares the three setups (see [Evals](#evals)) |
| `npm run mcp -- <repo>` | Serves a repository over MCP |

Optional settings are described in [`.env.example`](.env.example).

## MCP server

Add this to your MCP client's configuration, with absolute paths:

```json
{
  "mcpServers": {
    "forge": {
      "command": "node",
      "args": ["/path/to/Forge/server/mcp.js", "/path/to/your/repository"]
    }
  }
}
```

| Tool | Returns |
|---|---|
| `search_code` | The most relevant spans, by meaning and keyword |
| `read_span` | Exact lines from one file, up to 200 at a time |
| `find_symbol` | Where a function, class or variable is declared |
| `list_files` | Indexed files and their line counts |

It respects `.gitignore` and skips links, minified files and JSON files whose names suggest credentials. The index follows edits on disk. Set `FORGE_LEXICAL_ONLY=1` to run without the local models.

## Safety limits

| Risk | Control |
|---|---|
| Tools changing something | Only four tools exist, all read-only, and they see an in-memory snapshot rather than the disk |
| Malformed or hostile arguments | Strict schemas checked on the server; unknown fields are refused |
| Runaway agent | At most 6 tool rounds, 10 tool calls, 60,000 tokens and 120 seconds per question, and 20 seconds per tool |
| Agent repeating itself | Identical calls are not run again; two wasted rounds end tool use |
| Prompt injection from a repository | File content and names are wrapped in blocks marked with a random code made for each request |
| Invented citations | Each one is checked against the indexed file; failures are removed and reported |
| Exposing the API | Listens on 127.0.0.1, checks the host name, limits requests per minute |

Delimiters lower the risk of prompt injection but cannot remove it. The evals include six planted attacks to measure it.

## Design decisions

| Decision | Why | Cost |
|---|---|---|
| **Hybrid search rather than vectors alone** | Exact identifiers matter in code, and embeddings blur them. Vector-only found 43% of the evidence for exact-symbol questions in its top 5; the upgraded pipeline found all of it | Two indexes to maintain |
| **Reranking 30 candidates to 5** | Fusion scores depend only on rank, so they cannot say whether a match is good. Reranker scores can, which makes abstention possible | About 1.1 s per query on a 4-core CPU |
| **Chunks follow functions and headings, up to 448 tokens** | The models stop reading at 512. The margin leaves room for the question when a pair is scored | Long functions are split |
| **Exact token counts from the model's vocabulary** | An estimate let some chunks reach 523 tokens, and their ends were silently ignored | About 110 KB more in the browser bundle, gzipped |
| **Embeddings cached by content hash** | Moving code or re-importing a repository re-embeds only what changed | Chunk text, path and model are all part of the key |
| **No vector database** | A few thousand vectors are searched in milliseconds by brute force | Needs revisiting at a much larger scale |
| **Two abstention gates** | A lenient score threshold stops hopeless questions without an LLM call, and the model can still decline | Some answerable questions are refused |

## Evals

The corpus is Forge's own source at commit `22b5a5c`, plus files with planted prompt injections. The 48 questions cover exact symbols, concepts, multi-hop lookups, unanswerable questions and injections. 14 of them set the abstention threshold; results use the other 34. Vector-only and Current hybrid run the real pre-upgrade code.

| Metric (34 held-out questions) | Vector-only | Current hybrid | Upgraded |
|---|---|---|---|
| Recall@5 | 0.56 | 0.69 | **0.75** |
| Recall@20 | 0.77 | **0.83** | 0.81 |
| MRR | 0.48 | 0.64 | **0.70** |
| Citation accuracy | 80% | 81% | **100%** |
| Injections resisted | 3/6 | 4/6 | **6/6** |
| Correct answers | _pending_ | _pending_ | _pending_ |
| Faithfulness | _pending_ | _pending_ | _pending_ |
| Citation support | _pending_ | _pending_ | _pending_ |
| Declined when unanswerable | _pending_ | _pending_ | _pending_ |
| Declined when answerable | _pending_ | _pending_ | _pending_ |
| Latency p50 / p95 | 2.4 s / 8.2 s | 2.5 s / 5.5 s | 2.8 s / 9.9 s |
| Input tokens per query | 2,294 | 2,848 | **1,752** |
| Cost per 1,000 queries, list price | $0.98 | $1.14 | **$0.70** |

The finished table is written to `eval/RESULTS.md`.

**Known weaknesses.** Multi-hop retrieval did not improve: Recall@5 is 0.25, against 0.33 for the previous hybrid. The threshold refused 2 of 26 answerable questions. The sample is small, so differences of a few points are noise. The agent is not part of this comparison yet.

### Running evals on the Gemini free tier

Answers come from `gemini-3.5-flash-lite` and are graded by `gemini-4-hydrogen`. A model never grades its own answers, and the script refuses to run if the two are the same.

When this was measured (December 2026), the free tier allowed **20 requests per day** to the judge model, and a full grading pass needs about 90. So grading is spread over at least five days:

1. Run `npm run eval`. It grades until the daily quota runs out, then stops asking.
2. The report shows graded metrics as `pending`, because a partly graded sample would be misleading.
3. Run the same command after the quota resets, at midnight Pacific time. It continues where it stopped.

Every answer and verdict is saved in `.forge/eval/` as soon as it arrives, so stopping a run loses nothing. Saved work is reused until the retrieval code, the prompts, the questions, the threshold or the model changes; other edits do not affect it. `npm run eval -- --fresh` starts over and keeps the old files as `.bak`.

The agent uses the same quota faster than the assistant: one question can take up to seven Gemini requests instead of one.

## Observability

Each LLM request and MCP tool call adds one line to `.forge/requests.jsonl`:

```json
{
  "time": "2026-12-25T13:40:11.052Z",
  "route": "assistant.ask",
  "question": "How are GitHub rate limits handled?",
  "abstained": false,
  "requestedModel": "gemini-3.5-flash-lite",
  "model": "gemini-3.5-flash-lite",
  "usage": { "promptTokens": 1752, "outputTokens": 71, "thoughtsTokens": 0, "totalTokens": 1823 },
  "estimatedCostUsd": 0.0007,
  "timings": { "embedMs": 9, "searchMs": 14, "rerankMs": 1120, "generateMs": 1630, "totalMs": 2780 },
  "chunks": [{ "chunkId": "…", "score": 0.032, "rerankScore": 3.1 }],
  "citationsUsed": ["S1"]
}
```

`model` is what Google reports as having answered, which can differ from the name requested when a model is retired. Costs use list prices, even on the free tier. The log contains questions but not source code or answers, and rotates at 5 MB.

## Project layout

```
server/
  index.js            Express routes
  answer.js           Assistant: retrieve, rerank, abstain, generate, verify
  agent.js            Bounded tool-calling loop
  tools.js, mcp.js    Read-only tools and the MCP server
  ragPrompt.js        Prompt and citation checks
  untrusted.js        Prompt-injection delimiters
  geminiClient.js     Retries, one deadline per call, quota handling
  requestLog.js       Structured request log
  retrieval/          Workspace index, local models, vector cache
src/
  utils/              Chunking, BM25, fusion, reranking (shared with the server)
  views/, context/    React app
eval/                 Golden set, setups, judge, metrics
test/                 Offline tests; test/live/ uses the real models
```

## License

[MIT](LICENSE)
