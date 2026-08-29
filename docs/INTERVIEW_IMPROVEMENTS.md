# DataTalk — Small Improvements to Make It Interview-Ready

This is a checklist of **small, low-risk changes** that make the project look polished
in an entry-level interview. Nothing here is a rewrite. Each item is something you can
do in well under an hour, explain in one sentence, and that signals you think like an
engineer — not just someone who got an LLM to spit out code.

The goal isn't to add features. It's to **show judgment**: input validation, error
handling, tests, docs, and knowing your own code's weak spots. Interviewers care more
about that than about another agent.

Items are ordered by **impact-per-effort**. Do the top half and you're in good shape.

---

## Tier 1 — Do these first (highest payoff, lowest effort)

### 1. Write a real README with a 60-second "how to run it"
**Why it matters:** the first thing an interviewer does is try to run it. If they
can't, the conversation is over before it starts.

Make sure the root README answers, in order:
- What is this? (one paragraph, plain English)
- Prerequisites (Node version, the Python sidecar, a `GEMINI_API_KEY`)
- Exact commands to start `backend-node`, the frontend, and the sidecar
- A screenshot or GIF of it working

Add a tiny architecture diagram (the one from `docs/CORE_FUNCTIONALITY.md` is fine).
A README that lets someone run the app in one minute is worth more than any code change.

### 2. Fix the config coupling to the deleted Python backend
**Why it matters:** it looks broken, and an interviewer will notice immediately.

[config.ts:4](backend-node/src/config.ts:4) still loads its `.env` from the removed
Python backend and several paths point into `backend/`:

```ts
dotenv.config({ path: path.join(__dirname, '../../backend/.env') });
...
sessionsDir: path.join(__dirname, '../../backend/sessions'),
```

Move `.env`, `sessions/`, and `sample_data/` under `backend-node/` and update the
paths. Ship a `backend-node/.env.example` listing every variable (`GEMINI_API_KEY`,
`SIDECAR_URL`, `PORT`, …). This is a 15-minute change that removes a glaring smell.

### 3. Validate request inputs on every route
**Why it matters:** "what happens if the input is bad?" is the single most common
follow-up question. Right now `/api/chat` trusts the body
([chat.ts:13](backend-node/src/routes/chat.ts:13)):

```ts
const { session_id, question, options = {}, mode = 'auto', web_search = false } = req.body;
```

If `question` is missing/empty/not a string, it flows straight into the LLM. Add a
guard at the top of each handler — either a few `if` checks or a small `zod` schema:

```ts
if (typeof question !== 'string' || question.trim().length === 0) {
  return void res.status(400).json({ detail: 'question is required and must be a non-empty string.' });
}
if (question.length > 2000) {
  return void res.status(400).json({ detail: 'question is too long (max 2000 chars).' });
}
```

Even plain `if` checks score points. Mention `zod` and you score more.

### 4. Add a `.env.example` and make sure no secrets are committed
**Why it matters:** a committed `GEMINI_API_KEY` is an instant red flag (and a real
security incident). Run a quick check:

```bash
git log -p | grep -i "api_key\|gemini\|secret"   # should find nothing real
```

Confirm `.env` is in `.gitignore`, commit a `.env.example` with empty values, and if a
key was ever committed, rotate it and note that you did. Being able to say "I checked
git history for leaked secrets" is a great signal.

### 5. A one-paragraph "Known limitations" note in the README
**Why it matters:** interviewers love candidates who know what's wrong with their own
project. You already have the list in `docs/CORE_FUNCTIONALITY.md` §9. Pull the top 4
into the README ("in-memory sessions don't survive restart", "no auth", "SQL can be
valid-but-wrong", "sidecar sandbox not in this repo"). Volunteering weaknesses reads as
confidence, not insecurity.

---

## Tier 2 — Solid engineering signals (an afternoon each)

### 6. Add a handful of unit tests on the pure functions
**Why it matters:** "did you write tests?" — having *any* is a huge step up, and the
preprocessor is perfect for it because it's pure (no LLM, no DB, no network).

Pick the deterministic functions in
[preprocessor.ts](backend-node/src/core/preprocessor.ts) and
[confidence.ts](backend-node/src/core/confidence.ts):

```ts
// preprocessor.test.ts (vitest or jest)
import { detectIssues } from '../src/core/preprocessor';

test('removes exact duplicate rows automatically', () => {
  const rows = [{ a: 1 }, { a: 1 }, { a: 2 }];
  const [cleaned, autoFixes] = detectIssues(rows);
  expect(cleaned).toHaveLength(2);
  expect(autoFixes.some(f => f.step_id === 'duplicate_rows')).toBe(true);
});

test('flags numeric-as-text but does NOT auto-apply it', () => {
  const rows = Array.from({ length: 10 }, () => ({ price: '£1,200' }));
  const [, , mediumIssues] = detectIssues(rows);
  expect(mediumIssues[0].step_id).toContain('numeric_as_text');
});
```

Aim for ~10 tests across preprocessor, schema, and confidence. Add an `npm test` script
and a green badge. You don't need 80% coverage — you need to prove you know how.

### 7. Add structured logging instead of `console.warn`
**Why it matters:** shows you think about debugging in production. Right now errors are
swallowed silently in several places (e.g. chart recommendation, web search). Add a tiny
logger and log the *start, success, and failure* of each agent call with the session id.
Even a 10-line `logger.ts` wrapping `console` with timestamps and levels is enough to
talk about observability.

### 8. Centralise error handling with an Express error middleware
**Why it matters:** right now each route has its own `try/catch` returning
`{ detail: err.message }` — which can **leak internal error text to the client**. Add one
error-handling middleware at the end of [app.ts](backend-node/src/app.ts):

```ts
app.use((err, _req, res, _next) => {
  logger.error(err);
  res.status(err.status ?? 500).json({ detail: 'Internal server error' });
});
```

Then routes just `next(err)`. Cleaner code *and* you can explain why exposing
`err.message` to users is a small security issue.

### 9. Turn off the cache-leaks-stack-traces behaviour
**Why it matters:** a quick correctness fix. The chat route caches *failed* responses
the same as successful ones ([chat.ts:35](backend-node/src/routes/chat.ts:35)) — so a
transient Gemini hiccup gets cached and served for 20 future identical questions. Skip
caching when `result.error` or a low confidence is present:

```ts
if (!finalResult.error && Object.keys(cache).length < 20) cache[cacheKey] = finalResult;
```

Small, but exactly the kind of edge-case reasoning interviews probe for.

### 10. Add a request timeout / friendly message around LLM calls
**Why it matters:** the app makes 4–5 sequential Gemini calls per question; if one
hangs, the user waits forever. Wrap LLM calls so a slow/failed call returns a clean
"the model is taking too long, please retry" rather than a hung request. You already do
this for the sidecar (`AbortSignal.timeout(30_000)`) — point that out and mirror it for
Gemini.

---

## Tier 3 — Nice polish if you have time

### 11. One small, real PII format-regex improvement
You can talk about §8 of `CORE_FUNCTIONALITY.md` in the interview, but actually shipping
*one* value-format regex makes it concrete. In `extractSchema`, flag columns whose
sample values look like Aadhaar/PAN/email and auto-add them to sensitive columns:

```ts
const PII = { aadhaar: /\b\d{4}\s?\d{4}\s?\d{4}\b/, pan: /\b[A-Z]{5}[0-9]{4}[A-Z]\b/,
              email: /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/ };
```

Shipping even one shows you can go from "I know the gap" to "I closed it."

### 12. Add a health/readiness endpoint that checks dependencies
You have `/health` already, but make it actually check the sidecar and report it:

```json
{ "status": "ok", "sidecar": "up", "gemini_key_present": true }
```

Great for the "how would you know the system is healthy in prod?" question.

### 13. Type the `any`s in the hot paths
The orchestrator uses `Record<string, any>` heavily
([orchestrator.ts:115](backend-node/src/agents/orchestrator.ts:115)). You don't need to
fix all of it, but tightening the `runPrimaryAgent` return into a named interface shows
you value type safety. Mention `strict: true` in `tsconfig.json` as a goal.

### 14. A short `CONTRIBUTING.md` / project structure note
Two paragraphs: how the folders are laid out (`agents/`, `core/`, `routes/`) and how to
add a new agent. Shows you think about maintainability and onboarding.

### 15. Pin and document the Python sidecar
Since the sidecar isn't in this repo, at minimum add a `sidecar/README.md` (or a section)
explaining what it expects (`/execute-code`, `/health`), its port, and a
`requirements.txt`. An interviewer who can't start the sidecar can't see your best
feature (Python charts) work.

---

## What to actually say in the interview

When they ask "what would you improve?", don't list features — name these and explain
the *reasoning*:

- "Sessions are in-memory, so I'd move them to Redis or a DB so they survive restarts
  and scale past one process." (architecture awareness)
- "There's no auth — I'd add it before this touched real customer data." (security
  awareness)
- "The confidence score measures data coverage, not correctness — a SQL query can be
  valid but wrong, and I'd add result sanity-checks." (knowing the limits of your own
  metric)
- "I added input validation and tests on the pure functions; the LLM paths are harder
  to test deterministically, so I'd mock Gemini for those." (testing strategy)

Knowing the weaknesses cold is more impressive than hiding them.

---

## Suggested order of attack (a weekend)

1. README + run instructions + `.env.example` (Tier 1: #1, #4)
2. Fix config paths (#2)
3. Input validation on routes (#3)
4. ~10 unit tests on preprocessor/confidence (#6)
5. Don't-cache-errors fix (#9)
6. Error middleware + simple logger (#7, #8)
7. Add "Known limitations" to README (#5)

That covers the highest-signal items and is genuinely doable in a weekend.
