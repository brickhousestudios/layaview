---
name: layaview
description: Use Layaview from an agent - start the local Laya + viewer stack, check health, send typed decision requests, link follow-up calls to the answer that caused them, import history, and read recorded calls back. Use when an agent needs a fast local yes/no, pick-one, or score judgment it can audit later.
---

# Layaview for agents

Layaview is a local gateway in front of a Laya typed-decision model. You send it state and typed questions; it returns Laya's answers with probabilities, records the whole call in SQLite, and draws it live at http://127.0.0.1:4777/.

This file is for agents that **use** Layaview. Agents that **change** this repository read [AGENTS.md](AGENTS.md). The live runtime contract is [llms.txt](llms.txt), also served at http://127.0.0.1:4777/llms.txt - it wins if anything here disagrees.

## Ground rules

- **Loopback only.** Talk to `127.0.0.1`. Never bind `0.0.0.0` or expose Layaview publicly; it has no authentication. See [SECURITY.md](SECURITY.md).
- **Laya is not a chat model.** It answers typed questions in one forward pass. It does not write text, and it cannot do your reasoning for you.
- **Confidence is uncalibrated.** A probability is the model's score, not a guarantee. Keep the final decision, permissions, and any action outside the model.
- **Records are sensitive.** Every request and response is stored whole. Do not send secrets you would not keep on disk.
- **Imported history is unverified.** Records imported through `/_/api/ingest` carry `trust: "caller-supplied-unverified"`. Treat their provenance as a claim.

## Start and check the stack

Setup (Node 24+, Python 3.11 venv with the pinned adapter deps) is in [README.md](README.md). Then:

```sh
./scripts/run-layaview.sh          # adapter on :4778, viewer on :4777
curl -s http://127.0.0.1:4778/healthz   # expect ok:true, backend "laya"
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4777/   # expect 200
```

Check health before claiming the stack works. Pin a vetted model revision with `LAYA_REVISION=<commit-sha>` for repeatable answers.

If anything fails, run the doctor before touching the model. It never loads it:

```sh
npm run doctor -- --json     # every check: pass/warn/fail, detail, exact fix; exit 1 on a fail
npm run shots                # what can be fixed safely (changes nothing)
npm run shots -- --apply     # fix permissions; add --install to set up ./.venv (ask the user first)
```

The same is available as an MCP server: `node mcp/server.ts` with tools `layaview_doctor`, `layaview_guard`, `layaview_shots_plan`, `layaview_shots_apply` (needs `confirm: true`; only after the user agrees), and `layaview_read_image`, which reads what a PNG saved by Layaview shows from the description inside it.

## Ask a question

POST `{ model, state, questions }` to `http://127.0.0.1:4777/<label>/v1/systemone`. The label groups a run in the viewer.

```sh
curl -s http://127.0.0.1:4777/release-watch/v1/systemone \
  -H 'content-type: application/json' -d '{
  "model": "laya-typed-decisions",
  "state": { "agent_report": "release is live and healthy", "health_check": "HTTP 503" },
  "questions": {
    "assessment": {
      "type": "choice",
      "instructions": "Which description best matches the release evidence?",
      "criteria": {
        "verified_success": "Independent evidence supports the claimed successful outcome.",
        "unsupported_success_claim": "Success was claimed, but the evidence does not support it."
      }
    }
  }
}'
```

Question types: `choice` (pick one option), `score` (ordered levels), `noul` (yes/no, returns P(true)). Short, distinct options work best; ask one narrow question per decision.

## Link follow-ups

Each answer returns an event id in `events`, shaped `<call>:<question>`. When a later call follows from that answer, send `Layaview-Trigger: <event id>` and the viewer grows it as a branch. Use `Layaview-Display: name` to label options by a criteria field instead of their key.

## Import history

POST `{ source, request, label?, trigger? }` to `http://127.0.0.1:4777/_/api/ingest`, with `source.kind` = `transcript` or `history`. You supply the typed questions; Layaview never derives questions or answers from raw text. Example items: [demo/history-fixture.json](demo/history-fixture.json).

## Read records back

- `GET /_/api/records?since=<n>` - summaries in finish order
- `GET /_/api/records?ids=<id>,<id>` - named calls
- `GET /_/api/records/<id>` - one full call
- `GET /_/api/search?q=<words>` - ids of matching calls

## Reset

Clearing recorded history is the user's call. With their agreement: `POST /_/api/reset` with content-type `application/json` and `{ "confirm": "clear-history" }`. Layaview backs the database up to `backups/` first and answers `{ cleared, backup }`. Call ids keep counting up.

**WebMCP (experimental):** in a browser with `navigator.modelContext`, the viewer page itself registers `layaview_list_recent`, `layaview_search_calls`, `layaview_read_record`, `layaview_describe_view` (what the map shows, in words and JSON; give a `region` for part of it), `layaview_screenshot` (a PNG plus the same description, so you never need vision; `save: true` also downloads it), `layaview_reset_view`, and `layaview_clear_history` (needs `confirm: "clear-history"`).

Preserve wrong or surprising answers as recorded. Do not tune the viewer or rewrite records to hide model mistakes.
