# DataTalk — Core Functionality Reference

This document walks through the core engine of DataTalk: how a raw uploaded file
becomes clean data, how the multi-agent orchestrator decides what to do with a
question, how SQL and the Python sandbox execute, how charts are produced, and how
each answer is kept coherent, web-aware, and trustworthy. It closes with the data
security model (regex-based) and an honest list of the project's weaknesses.

The active backend is the TypeScript/Express service in `backend-node/`. The old
Python backend (`backend/`) is deleted from the working tree and only survives as
the "mirrors Python …" comments at the top of each file — the TS code is the source
of truth.

> Out of scope by request: the ML model lab and the news/globe visualisation are
> deliberately excluded.

---

## 0. The big picture

```
                         ┌────────────────────────────────────────────┐
   upload file  ──────►  │  /api/upload      parse + auto-clean        │
                         │  /api/preprocess  apply fixes → DuckDB file │
                         └───────────────────┬────────────────────────┘
                                             │  session (in-memory Map)
   ask question ─────►  /api/chat  ──►  processQuestion (orchestrator)
                                             │
        ┌───────────── classify (Gemini) + keyword override ───────────┐
        │            │              │              │            │       │
     sql_agent   code_agent    search_agent   compliance   general   (+ web in
     (DuckDB)    (Py sidecar)  (DuckDuckGo)   (rules+KB)             parallel)
        └──────────────────────── explain_agent (Gemini) ─────────────┘
                                             │
                          confidence + sources + follow-ups + compliance
                                             │
                                          response
```

Two processes are involved at runtime:

- **`backend-node`** — Express app, the orchestrator, DuckDB, all the agents. Talks
  to Google Gemini for the LLM steps.
- **Python sidecar** — a separate service on `http://127.0.0.1:8090` that actually
  runs generated Python code. It lives outside this repo; `backend-node` only holds
  the HTTP client for it ([sidecarClient.ts](backend-node/src/utils/sidecarClient.ts)).

State is held in a plain in-memory `Map` keyed by session id
([sessions.ts](backend-node/src/sessions.ts:3)):

```ts
export const sessions = new Map<string, Session>();
```

That single fact drives several of the disadvantages in §9 (no persistence, no
horizontal scaling).

---

## 1. Data ingestion & cleaning

The pipeline is deliberately **two-phase**: zero-risk fixes are applied silently;
anything that could change a value's meaning is *proposed* and waits for the user to
approve it. This is the most important design decision in the cleaning layer.

### 1.1 Upload & parse — `POST /api/upload`

[upload.ts](backend-node/src/routes/upload.ts) receives the multipart file, reads it
into a buffer, deletes the temp file immediately, and hands the bytes to the parser.

[fileHandler.ts](backend-node/src/core/fileHandler.ts) supports `.csv .tsv .xlsx
.xls .json`, enforces the size cap, and **normalises column names** — trim,
lowercase, spaces → underscores, and drops fully-empty columns:

```ts
// fileHandler.ts — cleanColumns
const newKeys = oldKeys.map((k) =>
  String(k).trim().replace(/\s+/g, '_').toLowerCase(),
);
```

So `"Loan Amount"` becomes `loan_amount` everywhere downstream — that consistency is
what lets the SQL agent reference columns reliably.

### 1.2 Detect issues — the two risk tiers

Still inside the upload handler, [preprocessor.ts](backend-node/src/core/preprocessor.ts)
runs `detectIssues()`. It returns three things: the (already auto-cleaned) rows, a
list of auto-fixes that were performed, and a list of *medium-risk* issues that need
a human decision.

**Auto (zero-risk, applied immediately):**

| Step | What it does |
|------|--------------|
| `empty_rows` | Drops rows where every value is null/blank |
| `duplicate_rows` | Removes exact duplicate rows (keeps first) |
| `whitespace` | Strips leading/trailing spaces from text cells |

**Medium-risk (detected, returned, NOT applied):**

| Step | Trigger | Proposed fix |
|------|---------|--------------|
| `numeric_as_text__<col>` | ≥80% of values are numeric once `£$€,%` stripped | Convert column to numbers |
| `null_filler__<col>` | 0 < null% ≤ 60% | Fill with **median** (numeric) or `"Unknown"` (text) |
| `date_standardise__<col>` | Date-like column name + ≥70% parseable | Convert to `YYYY-MM-DD` |

The numeric detector is a good example of the "heuristic, not certainty" approach:

```ts
// preprocessor.ts — isNumericText
const cleaned = (sample as string[]).map((s) => s.replace(/[£$€,%\s]/g, ''));
const numericCount = cleaned.filter((s) => !isNaN(parseFloat(s)) && s.length > 0).length;
return numericCount / sample.length >= 0.8;   // 80% threshold
```

Notice null-filling is skipped when a column is >60% empty — filling a mostly-empty
column with a median would invent data, so it's left alone.

### 1.3 Apply decisions & load into DuckDB — `POST /api/preprocess/apply`

[preprocess.ts](backend-node/src/routes/preprocess.ts) takes the `approved_step_ids`
the user ticked, applies only those (`applyDecisions()`), then materialises the
result into a **per-session DuckDB file**.

Each issue's `step_id` carries its column name (`null_filler__loan_amount`), so
`applyDecisions` routes each approval back to the right fixer:

```ts
// preprocessor.ts — applyDecisions
if (stepId.startsWith('null_filler__')) {
  const col = stepId.replace('null_filler__', '');
  const [fixed, res] = applyNullFiller(data, col);
  ...
}
```

Then the route builds everything the chat engine needs and stores it on the session:

- `extractSchema()` — per-column type inference (`INTEGER/REAL/BOOLEAN/DATETIME/TEXT`)
  plus a `missing_pct` that the confidence engine later reads
  ([schema.ts](backend-node/src/core/schema.ts:19)).
- `assessDataQuality()`, `detectAnomalies()` (±3σ outliers), `suggestMetrics()`
  (auto `total_*` / `avg_*` for numeric columns → seeds the semantic layer).
- Table name is sanitised against SQL reserved words and collisions
  ([preprocess.ts:20](backend-node/src/routes/preprocess.ts:20)).

Cleaned rows are written to a temp CSV and loaded via DuckDB's `read_csv_auto`
([database.ts:48](backend-node/src/core/database.ts:48)). The same session can absorb
**multiple tables** — a second upload attaches another table and the SQL agent can
join across them.

---

## 2. Agent orchestration

Everything funnels through `processQuestion()` in
[orchestrator.ts](backend-node/src/agents/orchestrator.ts:151). The chat route
([chat.ts](backend-node/src/routes/chat.ts)) is a thin wrapper that checks the cache,
calls the orchestrator, then appends the turn to `session.messages`.

The orchestration sequence:

**Step 0 — Compliance pre-screen (hard gate).** Before anything else, `preScreen()`
runs a regex/keyword check on the *question*. If it asks for raw PII it is blocked
outright and no LLM is ever called (see §8).

```ts
// orchestrator.ts
const block = preScreen(question);
if (block) return block as ChatResponse;
```

**Step 1 — Classify.** In `auto` mode, Gemini classifies the question into one of
five categories with a strict JSON contract
([CLASSIFY_SYSTEM_PROMPT](backend-node/src/agents/orchestrator.ts:13)):

`sql_query` · `visualization` · `statistical_analysis` · `web_search` · `general`

The classifier also returns `needs_web_context` and a `search_query` hint. If the
LLM call fails, it falls back to `sql_query` — the system degrades instead of
erroring.

**Step 1b — Deterministic keyword override.** LLM routing is not trusted blindly. A
hard-coded keyword list forces statistical routing regardless of what Gemini said:

```ts
// orchestrator.ts
const STATISTICAL_KEYWORDS = ['correlation','heatmap','distribution','histogram',
  'box plot','scatter','regression','outlier','cluster', ...];
if (mode === 'auto' && STATISTICAL_KEYWORDS.some((kw) => qLower.includes(kw))) {
  category = 'statistical_analysis';
}
```

This guard exists because "show me a correlation heatmap" must go to Python, never to
a SQL bar chart, and classifiers occasionally get that wrong.

**Step 2 — Run the primary agent**, dispatched by category in `runPrimaryAgent()`
([orchestrator.ts:115](backend-node/src/agents/orchestrator.ts:115)):

| Category | Agent | Engine |
|----------|-------|--------|
| `sql_query` / `visualization` | `runSqlAgent` | DuckDB |
| `statistical_analysis` | `runCodeAgent` | Python sidecar |
| `web_search` | `runSearchAgent` | DuckDuckGo |
| `general` | `handleGeneral` | local (no LLM) |

**Step 3 — Explain + enrich.** The raw agent output is never returned directly (except
`general`). It is passed to the **explain agent** which writes the human-facing
answer, then the orchestrator attaches confidence, sources, follow-up suggestions and
compliance annotations (§6, §7).

Mode can also be forced by the caller (`mode: 'sql' | 'analysis' | 'compliance'`),
bypassing the classifier entirely — useful for UI toggles.

---

## 3. The SQL agent

[sqlAgent.ts](backend-node/src/agents/sqlAgent.ts) turns natural language into a
DuckDB query, with **self-healing retries**.

**Prompt construction.** The system prompt
([SQL_SYSTEM_PROMPT](backend-node/src/agents/sqlAgent.ts:7)) is concatenated with the
live schema string and the semantic layer (custom + auto-suggested metrics), so the
model only ever sees real table/column names:

```ts
const fullSystem = SQL_SYSTEM_PROMPT +
  `\n\nSchema:\n${schemaStr}\n\nSemantic Layer:\n${semanticStr}`;
```

The prompt rules encode hard-won lessons: aggregate (`GROUP BY`) when a chart is
asked for, never `LIMIT` an aggregation unless "top N" was requested, return
`SELECT 'CANNOT_ANSWER'` when the schema can't answer.

**Execution with a 3-try ladder.** This is the resilience core
([sqlAgent.ts:119](backend-node/src/agents/sqlAgent.ts:119)):

```
try 1: run the generated SQL
  └─ on error → feed the error back to Gemini → "fix it"           (try 2)
       └─ still failing → ask for a SIMPLER query, temp 0.1→0.2     (try 3)
```

Each retry passes the **actual DuckDB error text** back to the model, which is far
more effective than asking it to regenerate blind. If all three fail, the user gets a
clean "Could not execute query" message rather than a stack trace.

**Output.** `cleanSql()` strips markdown fences and trailing semicolons. `columns_used`
is recovered by regex-matching schema column names against the SQL text
([sqlAgent.ts:88](backend-node/src/agents/sqlAgent.ts:88)) — this list feeds both the
confidence score and the sensitive-column check.

**Chart recommendation.** When a chart is wanted and the result has >1 row, a second
Gemini call ([CHART_SYSTEM_PROMPT](backend-node/src/agents/sqlAgent.ts:29)) picks a
chart type and x/y keys as JSON. The keys are validated against the actual result
columns before being trusted:

```ts
if (!available.includes(xKey)) xKey = available[0];
if (!available.includes(yKey)) yKey = available[1] ?? available[0];
```

The chart spec is returned to the frontend (which renders it, e.g. with Recharts);
the data is capped at 50 rows for the payload.

---

## 4. The Python sandbox & matplotlib charts

Statistical work (`correlation`, `histogram`, `regression`, clustering, …) needs real
Python. [codeAgent.ts](backend-node/src/agents/codeAgent.ts) generates the code and
ships it to the sidecar for execution — `backend-node` itself never runs Python.

**Code generation.** The system prompt
([CODE_SYSTEM_PROMPT](backend-node/src/agents/codeAgent.ts:9)) sets a tight contract
so output is executable as-is:

- The data is pre-loaded as a pandas DataFrame named `df`.
- Figures must be appended to a pre-initialised `_figures` list as **base64 PNG**:

```python
buf = io.BytesIO()
plt.savefig(buf, format='png', dpi=100, bbox_inches='tight', facecolor='#111827')
_figures.append(base64.b64encode(buf.read()).decode())
plt.close()
```

- Insights go through `print()` (captured as stdout).
- Output is raw code only — markdown fences are stripped defensively anyway:
  `code.replace(/^```(?:python)?\n?/i, '')`.

**Execution.** The generated code, the session id, and the table's rows are POSTed to
the sidecar ([sidecarClient.ts:47](backend-node/src/utils/sidecarClient.ts:47)):

```ts
const result = await sidecarExecuteCode({ code, session_id: session.db.sessionId, rows });
const images = result.artifacts.filter((a) => a.type === 'image').map((a) => a.b64);
```

The HTTP client enforces a **30-second timeout** (`AbortSignal.timeout(30_000)`) and
the sidecar URL is loopback-only and never exposed to the frontend
([sidecarClient.ts:1](backend-node/src/utils/sidecarClient.ts:1)). The sidecar returns
`{ stdout, stderr, artifacts[], error }`; image artifacts become the matplotlib
images on the response, and stdout becomes the evidence the explain agent narrates.

**Graceful degradation.** If the sidecar is down, the agent doesn't crash the request
— it returns the generated code plus a hint to start the sidecar
([codeAgent.ts:75](backend-node/src/agents/codeAgent.ts:75)). The user still sees what
*would* have run.

> Security note: the actual sandboxing (resource limits, import restrictions, network
> isolation) lives in the sidecar, which is **not in this repo**. From this codebase's
> perspective the only guards are the 30s timeout and loopback binding — see §9.

---

## 5. Conversation context

Context is what makes the chat feel coherent across turns. Three mechanisms work
together.

**5.1 Rolling history window.** Every answer is stored on `session.messages`
([chat.ts:39](backend-node/src/routes/chat.ts:39)). On each new question the
orchestrator takes the **last 6 messages**, truncates each to 400 chars, and formats
them as a `User:/Assistant:` transcript
([orchestrator.ts:165](backend-node/src/agents/orchestrator.ts:165)):

```ts
const rawHistory = (session.messages ?? []).slice(-6);
... lines.push(`${role}: ${content}`);
conversationHistory = lines.join('\n');
```

**5.2 History is injected at two points.** It is fed to the **classifier** (so "now as
a pie chart" resolves against the prior question) *and* to the **explain agent** (so
follow-ups read naturally). The explain prompt has an explicit rule for it:

> "If the conversation history shows prior questions, use that context for coherent
> follow-up answers." — [explainAgent.ts:28](backend-node/src/agents/explainAgent.ts:28)

**5.3 Schema + semantic layer as persistent context.** Beyond the chat transcript,
every agent is grounded in the session's schema and semantic layer (defined metrics).
That's the "context" that never scrolls out of the window — it's passed fresh on
every call.

**Limits to be aware of:** the window is a fixed 6 messages / 400 chars, with no
summarisation. Long conversations silently forget early turns, and only the textual
answer is remembered — not the underlying result rows (see §9).

---

## 6. Web knowledge

External context (news, trends, market figures the dataset can't contain) comes from
the **search agent** ([searchAgent.ts](backend-node/src/agents/searchAgent.ts)), which
scrapes DuckDuckGo via `duck-duck-scrape` — no API key needed.

There are **two paths** by which web results get pulled in:

1. **User toggle (`web_search: true`).** The orchestrator runs the primary agent and a
   web search *in parallel*, so the web round-trip costs no extra latency
   ([orchestrator.ts:208](backend-node/src/agents/orchestrator.ts:208)):

   ```ts
   const [primary, web] = await Promise.all([
     runPrimaryAgent(question, session, category, includeChart, totalRows),
     runSearchAgent({ query: sq, max_results: 5 }),
   ]);
   ```

2. **LLM-flagged (`needs_web_context`).** If the classifier decided the question needs
   outside context, a smaller (3-result) search runs after the primary agent
   ([orchestrator.ts:224](backend-node/src/agents/orchestrator.ts:224)).

**Query shaping.** `buildSearchQuery()` biases vague questions toward the banking
domain so results are relevant ("…banking industry trends") unless the question
already contains finance keywords
([searchAgent.ts:70](backend-node/src/agents/searchAgent.ts:70)).

**Fusion into the answer.** Web results are handed to the explain agent as a labelled
block, and the prompt forces the model to *actually use them* rather than hedge:

> "If agent_type is 'search_agent': web search results ARE your primary source.
> Extract actual answers with numbers and dates. Do NOT say you cannot find info if
> results are provided." — [explainAgent.ts:26](backend-node/src/agents/explainAgent.ts:26)

Each source is also surfaced to the user as a clickable citation in `sources[]`
([orchestrator.ts:270](backend-node/src/agents/orchestrator.ts:270)), and the presence
of corroborating web results raises the confidence score (§7).

---

## 7. Keeping answers good every time

Several layers conspire to make answers consistent, readable, and self-aware.

**7.1 The explain agent — one voice for every path.** Whatever the primary agent did
(SQL rows, Python stdout, web snippets), the final prose is always written by
[explainAgent.ts](backend-node/src/agents/explainAgent.ts) under a strict style
contract: bold direct answer on line one, ≤5 bullets, real numbers, no SQL/code/jargon,
optional `**Recommendation:**`. This is why a SQL answer and a stats answer *read* the
same way.

The orchestrator picks the best available evidence to feed it
([orchestrator.ts:242](backend-node/src/agents/orchestrator.ts:242)):

```ts
const explainData = result.data?.length ? result.data
  : result.stdout ? result.stdout
  : webResults.length ? webResults : [];
```

**7.2 Confidence scoring.** Every answer carries a 0–100 score with a breakdown
([confidence.ts](backend-node/src/core/confidence.ts)). It's a weighted blend:

```
total = row_coverage   * 0.25   // rows_used / total_rows
      + completeness    * 0.25   // 100 − avg(missing_pct of used cols)
      + schema_match    * 0.20   // used columns that really exist
      + web_corroboration*0.15   // capped at 4 web results
      + compliance_check * 0.15  // compliant=100 / warning=50 / blocked=0
```

A SQL error short-circuits the whole thing to a hard-coded score of 20, so a broken
query can never look confident ([confidence.ts:21](backend-node/src/core/confidence.ts:21)).
This number is honest about its inputs — it measures *coverage and validity*, not
semantic correctness (see §9).

**7.3 Follow-up suggestions.** A small Gemini call proposes exactly 3 next questions
grounded in the real columns, skipped entirely on error
([orchestrator.ts:72](backend-node/src/agents/orchestrator.ts:72)).

**7.4 Response caching.** Identical question + options hashes (MD5) to a cache key per
session; repeats return instantly with `from_cache: true`. The cache is capped at 20
entries ([chat.ts:23](backend-node/src/routes/chat.ts:23)).

**7.5 Resilience everywhere.** Classifier failure → defaults to SQL. Chart
recommendation failure → no chart, answer still returned. Explain failure → falls back
to raw stdout. The user gets *something* useful even when an LLM call fails.

---

## 8. Data security (regex / rule based)

> Per request this section covers only the **deterministic regex/keyword** controls —
> not any model-based PII detection.

There are exactly **two** regex/keyword security controls in the codebase today, both
in the compliance layer.

### 8.1 PII query pre-screen (hard block)

[complianceRules.ts:6](backend-node/src/core/complianceRules.ts:6) holds a keyword
list and `checkPiiQuery()` substring-matches the user's question against it *before
any LLM runs*:

```ts
const PII_PATTERNS = [
  'aadhaar','aadhar','uid','biometric','fingerprint','iris',
  'pan_number','pan number','passport','voter_id','voter id',
  'ssn','social security','dob','date_of_birth','date of birth',
  'password','pin','cvv','credit_card','debit_card',
];

export function checkPiiQuery(question: string): Record<string, string> | null {
  const q = question.toLowerCase();
  for (const pattern of PII_PATTERNS) {
    if (q.includes(pattern)) return { rule: 'PII_EXPOSURE', status: 'blocked', message: '…' };
  }
  return null;
}
```

If it matches, `preScreen()` in the orchestrator returns a blocked response with a
zero-confidence score and a DPDP-Act explanation — **the question never reaches
Gemini, DuckDB, or the sidecar** ([orchestrator.ts:177](backend-node/src/agents/orchestrator.ts:177)).

### 8.2 Sensitive-column summary bypass

The caller can pass `sensitive_columns`. After the primary agent runs, if any column
it touched is on that list, the AI summary is suppressed and replaced with a security
notice — the model never sees those values
([orchestrator.ts:233](backend-node/src/agents/orchestrator.ts:233)):

```ts
const hasSensitiveData = sensitiveColumns.length > 0 && result.columns_used?.some(
  (c) => sensitiveColumns.map((s) => s.toLowerCase()).includes(c.toLowerCase()),
);
if (hasSensitiveData) {
  answer = '⚠️ **Security Notice:** The results contain sensitive columns. '
         + 'AI-generated summary is not available for this query.';
}
```

### 8.3 Honest gaps in the current regex approach

The current controls are **shallow** and you should know exactly where they stop:

- **Question-only, not data-aware.** `checkPiiQuery` inspects the *question text*. A
  question like "show me all customer rows" sails through even if the table contains
  raw Aadhaar/PAN values, because no banned keyword appears.
- **Substring matching is brittle.** `'pan number'` blocks but `'pan no.'`,
  `'aadhar #'`, or a typo does not. There is no actual *format* regex (12-digit
  Aadhaar, 10-char PAN `[A-Z]{5}[0-9]{4}[A-Z]`, etc.).
- **No value masking.** Even with the sensitive-column bypass, the *raw rows* are
  still returned in `data[]` to the frontend — only the LLM summary is withheld. There
  is no redaction of the values themselves.
- **`sensitive_columns` is caller-supplied.** Nothing auto-detects which columns are
  sensitive; if the frontend doesn't pass the list, the bypass never fires.

### 8.4 How to close these gaps (future work)

Concrete, regex-first improvements that fit the existing architecture:

1. **Value-format PII detection on upload.** In `extractSchema()` /
   `assessDataQuality()`, scan a sample of each column against PII *format* regexes and
   flag matches as auto-sensitive:

   ```ts
   const PII_VALUE_PATTERNS = {
     aadhaar: /\b\d{4}\s?\d{4}\s?\d{4}\b/,
     pan:     /\b[A-Z]{5}[0-9]{4}[A-Z]\b/,
     email:   /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/,
     phone:   /\b(?:\+91[- ]?)?[6-9]\d{9}\b/,
     ifsc:    /\b[A-Z]{4}0[A-Z0-9]{6}\b/,
   };
   ```
   Columns whose sample hits a pattern above a threshold get added to
   `sensitive_columns` automatically — removing the reliance on the caller (§8.3).

2. **Output redaction, not just summary suppression.** When a column is sensitive,
   mask the values in `data[]` before returning (`****1234`), so the raw PII never
   leaves the server even in the data payload.

3. **Replace substring match with anchored regex + word boundaries** in
   `PII_PATTERNS`, and cover common abbreviations/typos, so `checkPiiQuery` is harder
   to bypass.

4. **Audit log.** Record every blocked/sensitive query (question, matched rule,
   timestamp) to a file or table — currently nothing is logged, so a compliance review
   has no trail.

5. **Strengthen the sidecar sandbox** (network/import/resource limits) — the regex
   layer protects *data egress*, but generated Python is the other attack surface
   (see §9).

---

## 9. Disadvantages & limitations

A frank assessment of where this design is weak.

**Architecture / state**
- **Volatile in-memory sessions.** Everything lives in a single-process `Map`
  ([sessions.ts](backend-node/src/sessions.ts)). A restart wipes all sessions
  (schemas, history, cache); only the per-session `.duckdb` file on disk survives, and
  nothing reloads it. No persistence, no multi-instance scaling, no shared cache.
- **Unbounded memory growth.** Sessions and their full row arrays are never evicted.
  Many/large uploads will exhaust RAM — rows are held *both* in DuckDB *and* in
  `session.tables[*].rows`.
- **Single-tenant assumptions.** Session ids are unguessable UUIDs but there is **no
  authentication** on `/api/chat` etc.; anyone with a session id has full access.

**LLM dependency**
- **Hard dependency on Gemini.** Classify, SQL gen, chart pick, explain, follow-ups
  are all LLM calls. Latency stacks up (often 4–5 sequential model calls per question)
  and an API outage degrades every path.
- **Non-determinism & hallucination.** Despite the 3-try SQL ladder and keyword
  overrides, the model can still produce a *valid-but-wrong* query. The confidence
  score will not catch this — it measures coverage, **not correctness**.
- **Cost/latency of the explain layer.** Even a trivial count triggers a full
  explain-agent generation.

**Cleaning pipeline**
- **Heuristic thresholds (80% / 60% / 70%) are fixed** and not user-tunable. Edge
  cases (a column that is 79% numeric) silently get no fix.
- **Naive date parsing.** `new Date(string)` is locale-ambiguous — `03/04/2024` is
  guessed, not confirmed, risking DD/MM vs MM/DD errors.
- **Median/`"Unknown"` imputation can bias analysis** and is presented as a safe
  "medium-risk" fix.

**Context**
- **Fixed 6-message / 400-char window, no summarisation.** Long chats forget early
  turns. Only answer *text* is retained — the actual result rows from prior turns are
  gone, so "filter that further" can't truly re-use previous data.

**Web search**
- **Unofficial DuckDuckGo scraping** (`duck-duck-scrape`) is fragile — it can break
  without notice, has no SLA, and returns no structured/dated data guarantees. Failures
  are swallowed, so the user may silently get no web context.

**Python sandbox**
- **Sandbox security lives entirely outside this repo.** From `backend-node` the only
  guards are a 30s timeout and loopback binding. If the sidecar runs `exec()` without
  strong isolation, LLM-generated code is an RCE surface. This must be verified
  independently.
- **Sidecar is a single point of failure** for all statistical analysis; if it's down,
  that whole category returns only the un-run code.

**Security (per §8.3)**
- PII checks are question-only, substring-based, no value masking, no audit log, and
  rely on a caller-supplied sensitive-column list.

**Operational**
- **Config reads from the deleted Python backend's `.env`**
  ([config.ts:4](backend-node/src/config.ts:4)) and several paths still point into
  `backend/` — brittle coupling to a removed codebase.
- **MD5 cache key** ([chat.ts:24](backend-node/src/routes/chat.ts:24)) is fine for
  caching but the 20-entry cap means popular sessions thrash.

---

## Appendix — file map

| Concern | File |
|---------|------|
| Orchestrator | [agents/orchestrator.ts](backend-node/src/agents/orchestrator.ts) |
| SQL agent | [agents/sqlAgent.ts](backend-node/src/agents/sqlAgent.ts) |
| Code agent (Python) | [agents/codeAgent.ts](backend-node/src/agents/codeAgent.ts) |
| Search agent | [agents/searchAgent.ts](backend-node/src/agents/searchAgent.ts) |
| Explain agent | [agents/explainAgent.ts](backend-node/src/agents/explainAgent.ts) |
| Compliance agent | [agents/complianceAgent.ts](backend-node/src/agents/complianceAgent.ts) |
| Cleaning engine | [core/preprocessor.ts](backend-node/src/core/preprocessor.ts) |
| Schema / quality | [core/schema.ts](backend-node/src/core/schema.ts) |
| DuckDB manager | [core/database.ts](backend-node/src/core/database.ts) |
| Confidence | [core/confidence.ts](backend-node/src/core/confidence.ts) |
| PII / compliance rules | [core/complianceRules.ts](backend-node/src/core/complianceRules.ts) |
| Sidecar HTTP client | [utils/sidecarClient.ts](backend-node/src/utils/sidecarClient.ts) |
| File parsing | [core/fileHandler.ts](backend-node/src/core/fileHandler.ts) |
| Upload route | [routes/upload.ts](backend-node/src/routes/upload.ts) |
| Preprocess/apply route | [routes/preprocess.ts](backend-node/src/routes/preprocess.ts) |
| Chat route | [routes/chat.ts](backend-node/src/routes/chat.ts) |
| Session store | [sessions.ts](backend-node/src/sessions.ts) |
