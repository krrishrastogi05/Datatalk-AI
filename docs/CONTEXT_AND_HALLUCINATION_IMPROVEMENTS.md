# DataTalk — Small Improvements: Chat Context & Hallucination

This document focuses on two things an interviewer *will* poke at in an LLM project:

1. **Does the chat actually remember the conversation properly?**
2. **How do you stop the model from making things up?**

Every item is small (an hour or less), grounded in the current code, and explainable in
one sentence. None of it is a rewrite. The point is to show you understand *where* an
agentic data app leaks context and *where* it can hallucinate — and that you closed the
easy gaps.

---

## Part A — Maintaining chat context properly

### How context works today (so you can talk about it)
On each question the orchestrator builds a transcript from the **last 6 messages**,
truncating each to **400 characters**, and injects it into both the classifier and the
explain agent ([orchestrator.ts:165](backend-node/src/agents/orchestrator.ts:165)):

```ts
const rawHistory = (session.messages ?? []).slice(-6);
const content = (m.content || m.answer || '').slice(0, 400);
```

That works for simple follow-ups but has four concrete weak spots. Each has a small fix.

---

### A1. The cache ignores conversation history → wrong answers on follow-ups
**The bug:** the chat cache key is built from `question + options` only
([chat.ts:23](backend-node/src/routes/chat.ts:23)):

```ts
const cacheStr = question.toLowerCase().trim() + JSON.stringify(mergedOptions, ...);
const cacheKey = crypto.createHash('md5').update(cacheStr).digest('hex');
```

So if a user asks **"break it down by region"** in two *different* conversations, the
second one gets the **first conversation's cached answer** — even though "it" refers to
something completely different. Context is silently lost.

**The fix:** include a hash of the recent conversation in the cache key, or simply skip
the cache for short/context-dependent questions (pronouns like "it", "that", "those",
"this"):

```ts
const isContextDependent = /\b(it|that|those|this|them|same|above|previous)\b/.test(question.toLowerCase());
const cacheKey = isContextDependent ? null : md5(cacheStr);
```

Great to mention: "the cache was correct for stateless questions but unsafe for
follow-ups, so I scoped it."

---

### A2. Only the answer *text* is remembered — not the data behind it
**The gap:** history stores the prose answer, not the rows/SQL/columns that produced it.
So a follow-up like **"filter that to last year"** has nothing concrete to build on —
the model has to re-guess the query from scratch.

**The fix:** persist a tiny "last result" object on the session and feed a one-line
summary of it into the next turn:

```ts
// after producing a result, store the essentials (not the full rows)
session.lastResult = {
  sql: result.sql_query,
  columns: result.columns_used,
  rowCount: result.row_count,
  // optionally the first 3 rows as a sample
};
```

Then add one line to the classifier/SQL context: *"Previous query used columns X on N
rows; SQL was: …"*. This makes "filter that further" actually work and is the single
biggest context win.

---

### A3. The 400-char / 6-message window is fixed and silent
**The gap:** long answers get chopped at 400 chars mid-sentence, and turn 7 silently
forgets turn 1. There's no signal that anything was dropped.

**Small improvements (pick one):**
- Keep the **last 3 full turns** verbatim and a **one-line summary** of older ones,
  instead of hard-truncating all 6.
- Truncate on a word boundary, not mid-word: `content.slice(0, 400).replace(/\s\S*$/, '…')`.
- Make the window size a named constant (`HISTORY_TURNS = 6`, `HISTORY_CHARS = 400`) so
  it's tunable and self-documenting rather than a magic number.

You don't need real summarization (that's another LLM call). Just stop the silent
truncation.

---

### A4. The dataset itself isn't "pinned" in context
**The gap:** the schema is passed to each agent, but across a long chat the model can
drift on *which* columns exist. A cheap anchor helps.

**The fix:** prepend a tiny, stable "dataset card" to the history block — table name,
column list, row count — so every turn re-grounds on the real schema:

```ts
const datasetCard = `Dataset: ${tableName} (${rowCount} rows). Columns: ${columnNames.join(', ')}.`;
```

This is one string and it measurably reduces "you don't have that column" confusion.

---

## Part B — Reducing hallucination

The dangerous case in a data tool isn't a chatty model — it's a model that **invents a
number** or **answers a question the data can't support**. Here's where that can happen
today and the small guards that stop it.

---

### B1. Guard the explain agent against empty / missing data
**The risk:** the explain agent is always called, even when the SQL returned **0 rows**
or the Python sandbox printed nothing. With no real data in front of it, an LLM will
happily fabricate a plausible-sounding answer.

Look at how evidence is chosen ([orchestrator.ts:242](backend-node/src/agents/orchestrator.ts:242)):

```ts
const explainData = result.data?.length ? result.data
  : result.stdout ? result.stdout
  : webResults.length ? webResults : [];   // ← can be empty!
```

**The fix:** short-circuit *before* calling the LLM when there's no evidence:

```ts
if (!explainData.length && !result.error) {
  answer = "I ran the analysis but it returned no matching data, so I can't answer that "
         + "from your dataset. Try adjusting the filter or column.";
} else {
  answer = await runExplainAgent({ ... });
}
```

This is the highest-value anti-hallucination change: **no data in → no story out.**

---

### B2. Surface "CANNOT_ANSWER" honestly instead of guessing
**Good news:** the SQL agent already has an honesty mechanism — it returns
`SELECT 'CANNOT_ANSWER'` when the schema can't answer, and the agent turns that into a
clean error ([sqlAgent.ts:145](backend-node/src/agents/sqlAgent.ts:145)). Keep using it,
and make sure the **frontend shows that message prominently** rather than burying it.

**Small add:** extend the same idea to the explain prompt — add a rule:
*"If the provided data does not contain the answer, say so plainly. Never estimate or
invent numbers that are not in the data."* The explain prompt already forbids jargon;
this just adds an explicit anti-fabrication rule
([explainAgent.ts:20](backend-node/src/agents/explainAgent.ts:20)).

---

### B3. Show the evidence next to the answer (verifiability)
**Why it matters:** the cheapest defense against hallucination is letting the user
check. The response already returns `sql_query`, `python_code`, `data`, and `sources`
— make sure the **frontend always renders the underlying table/SQL** alongside the prose
answer, not hidden behind a toggle.

In the interview: "I don't try to make the model perfectly truthful — I make it
*auditable*, so a wrong number is visible next to the data that disproves it." That's a
mature answer.

---

### B4. Warn the user when confidence is low
**The gap:** the confidence score is computed
([confidence.ts](backend-node/src/core/confidence.ts)) but a Low score and a High score
look the same to a user reading the answer text.

**The fix:** when `confidence.level === 'Low'`, prepend a visible disclaimer to the
answer:

```ts
if (confidence.level === 'Low') {
  answer = `> ⚠️ *Low confidence — this answer may be incomplete; verify against the data below.*\n\n` + answer;
}
```

Tiny change, but it directly ties your existing metric to user-facing honesty.

> Be ready to say: "confidence here measures **data coverage**, not **correctness** — a
> query can be valid SQL but answer the wrong question. The disclaimer plus the visible
> SQL are how I mitigate that." Naming this limit is itself a strong signal.

---

### B5. Keep the explain agent's numbers tied to the data
**The risk:** the explain agent restates numbers from the data, and an LLM can subtly
change a figure (e.g. round ₹1,234,567 to "about ₹1.2M" — usually fine, but it can also
just get it wrong).

**Small mitigations:**
- Keep temperature low for the explain call — it's already `0.3`
  ([explainAgent.ts:79](backend-node/src/agents/explainAgent.ts:79)); you can drop it to
  `0.1` for more deterministic, less "creative" summaries.
- Pass the data as a clean JSON table (already done, capped at 20 rows) so the model
  copies rather than recalls.
- For single-number answers (a `COUNT`, a `SUM`), consider injecting the exact value
  into the answer programmatically instead of trusting the model to echo it.

---

### B6. Don't let web results override the dataset silently
**The risk:** when web search is on, snippets are fed to the explain agent as a
"primary source" ([explainAgent.ts:26](backend-node/src/agents/explainAgent.ts:26)). A
scraped snippet can be wrong, outdated, or irrelevant, and the model may state it as
fact.

**Small fix:** the response already attaches `sources[]` with URLs
([orchestrator.ts:270](backend-node/src/agents/orchestrator.ts:270)) — make sure every
web-derived claim is **cited inline** and the UI shows the source link. Add a prompt
rule: *"Attribute every web-sourced fact to its source title; never present a web
snippet as if it came from the user's data."*

---

## Quick reference: what changed and why

| # | Change | Stops what |
|---|--------|-----------|
| A1 | Scope cache by conversation / skip for follow-ups | Wrong cached answer on context-dependent questions |
| A2 | Persist last SQL/columns/rowcount in session | Follow-ups like "filter that" losing context |
| A3 | Word-boundary truncation + keep last 3 turns full | Silent mid-sentence context loss |
| A4 | Pin a "dataset card" each turn | Model drifting on which columns exist |
| B1 | Short-circuit explain when no data | Fabricated answers from empty results |
| B2 | Honor CANNOT_ANSWER + anti-fabrication prompt rule | Guessing when schema can't answer |
| B3 | Always show SQL/data next to the answer | Unverifiable claims |
| B4 | Low-confidence disclaimer | Over-trusting weak answers |
| B5 | Lower temp + inject exact numbers | Subtly altered figures |
| B6 | Inline web citations + attribution rule | Web snippets stated as dataset facts |

---

## Suggested order (one focused day)

1. **B1** — short-circuit explain on empty data (biggest single anti-hallucination win)
2. **A1** — fix the cache/context collision
3. **A2** — remember the last result for follow-ups
4. **B4** — low-confidence disclaimer
5. **B2 / B6** — anti-fabrication + attribution prompt rules
6. **A3 / A4** — cleaner truncation + dataset card

The first three are the ones an interviewer will most appreciate, because they show you
found *real* context/hallucination bugs in your own code and fixed them simply.
