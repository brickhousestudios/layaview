# Layaview

Layaview is a local-first live visualizer for **Laya** decision-model calls. It is a BrickHouse fork of [Jeview](https://github.com/andududu/jeview), preserving Jeview's event graph, local SQLite history, search, labels, and trigger-chain visualization while replacing TypeSafe Jev with a local Laya backend.

```text
your code
    ↓
Layaview 127.0.0.1:4777
    ↓
local Laya adapter 127.0.0.1:4778
    ↓
Laya typed-decisions model
```

## What is Laya?

Laya ([`convaiinnovations/laya-typed-decisions`](https://huggingface.co/convaiinnovations/laya-typed-decisions)) is not a chat model. It is a small typed decision model: you give it some state and a set of typed questions (pick one of these options, score this, yes or no), and it returns an answer with a probability for each question in one forward pass. There is no text generation and no sampling. It runs on CPU.

That makes it useful as a fast local judge or router inside an agent loop, and Layaview is the window onto it: every decision is recorded, searchable, and drawn as a live graph, with follow-up calls linked to the answer that caused them.

The fork started from Jeview commit `495a4e43e9d67e495a66ab0d9e55ac1c5c4040d6`. The original MIT license and attribution are preserved. See [UPSTREAM.md](UPSTREAM.md).

## Security and deployment — read this first

Layaview is **loopback-only by design and has no authentication**. The viewer, the records API, the ingest endpoint, and the adapter's decision endpoint are open to anything that can reach the port — that is safe only because the port is `127.0.0.1` on your own machine.

- **Never bind `0.0.0.0`** or any public interface.
- **Never expose Layaview through Tailscale Funnel or a public reverse proxy.** The only sanctioned remote route is Tailscale Serve on a private tailnet, where the tailnet itself is the fence.
- **Treat the records database as sensitive.** Every call is stored whole, request and response. Imported history is caller-supplied and unverified, and is marked that way in every record.

The full model, including its honest limits, is in [SECURITY.md](SECURITY.md).

## What Layaview does

A client sends a System One-shaped body `{ model, state, questions }`. Layaview forwards the exact body to the configured Laya adapter, returns Laya's answer, adds one event id per answer, stores the call in a local SQLite database, and draws the decisions live.

Laya inference remains a separate process. Layaview owns visualization, history, event ids, labels, search, and trigger relationships; the Python adapter owns model loading and inference.

## Run it

Layaview needs Node 24 or later. The included adapter needs a Python environment with Laya and a CPU-compatible PyTorch install. The adapter's dependencies are pinned exactly in [adapter/requirements.txt](adapter/requirements.txt); install the CPU torch wheel first, then the pinned set:

```sh
uv venv .venv --python 3.11
uv pip install --python .venv/bin/python torch==2.2.2 --index-url https://download.pytorch.org/whl/cpu
uv pip install --python .venv/bin/python -r adapter/requirements.txt
```

See [adapter/README.md](adapter/README.md) for the adapter details.

The adapter loads the model `convaiinnovations/laya-typed-decisions` from Hugging Face. No model revision is pinned by default, so a fresh install can pick up a changed checkpoint: pin a vetted revision with `LAYA_REVISION=<commit-sha>` (or point `LAYA_MODEL` at a local model directory) before relying on the adapter's answers.

To start both the local Laya adapter and the viewer together (using `.venv` or `LAYAVIEW_PYTHON`):

```sh
./scripts/run-layaview.sh
```

This starts:

- Laya adapter: `http://127.0.0.1:4778/v1/systemone`
- Layaview: `http://127.0.0.1:4777/`

The launcher waits for `/healthz` before starting Layaview and stops the adapter when Layaview exits.

To run only the viewer against an already-running adapter:

```sh
./launch.sh --laya-endpoint http://127.0.0.1:4778/v1/systemone
```

## Send decisions through it

POST to `http://127.0.0.1:4777/v1/systemone`. Group calls into a run by putting a label before the path, for example `http://127.0.0.1:4777/mythos-5/v1/systemone`.

Every answer comes back with an event id in `events`. When a later call follows from one answer, send that event id with `Layaview-Trigger: <event id>`. The new call then grows from that answer in the live map.

`Layaview-Display` can select a display field from structured choice criteria. Legacy `Jeview-Trigger` and `Jeview-Display` headers remain accepted for upstream compatibility, but neither spelling is forwarded to Laya.

Agents and scripts can read `http://127.0.0.1:4777/llms.txt` for the live contract. Agents using Layaview start with [SKILL.md](SKILL.md); agents changing the repo start with [AGENTS.md](AGENTS.md).

## Import transcript or history

Besides live traffic, Layaview imports one structured history item at a time:

```sh
curl -X POST http://127.0.0.1:4777/_/api/ingest -H "content-type: application/json" -d '{
  "source": { "kind": "transcript", "id": "turn-17", "text": "agent said deployment succeeded" },
  "label": "optional-run-label",
  "trigger": "optional-prior-event-id",
  "request": { "model": "laya-typed-decisions", "state": {}, "questions": { "...": "typed questions" } }
}'
```

`source.kind` is `transcript` or `history`. The `request` runs through the same local Laya adapter and persistence path as a live call, and the source provenance is stored beside the record and searchable.

The endpoint imports structured items only. It does **not** automatically turn arbitrary transcripts into questions: the caller supplies the typed questions explicitly in `request.questions`, and Layaview never derives questions, answers, or confidence from raw transcript text.

A prepared three-item history lives in `demo/history-fixture.json` (a transcript assessment, a follow-up linked to its answer, and a history import). With the stack running via `scripts/run-layaview.sh`, import it in order with one command: `scripts/demo-history.sh`.

## Local-only security model

Layaview and the included adapter bind to `127.0.0.1` only by default. Layaview keeps Jeview's Host and Origin protections and strips caller authorization, cookies, origins, and its own control headers before forwarding a request.

Calls are stored in `layaview.sqlite` under the selected data directory. The data directory is mode `0700` and the database is mode `0600`.

There is no TypeSafe API-key requirement and no TypeSafe dollar-cost estimate. Layaview may display local input-token metadata if an adapter returns it, but it does not price local inference.

Do not expose Layaview or the adapter on a public interface. Recorded calls may contain private state.

## Options

- `--port 4777`
- `--dir ~/.local/share/layaview`
- `--laya-endpoint http://127.0.0.1:4778/v1/systemone`
- `--allow-host <hostname>` (or `LAYAVIEW_ALLOW_HOST`) — allow one additional exact `Host` / `Origin` hostname (for example a private Tailscale Serve `*.ts.net` name) while keeping the server bound to `127.0.0.1`

`--jev-endpoint` remains a compatibility alias for `--laya-endpoint`; do not use both at once.

## Development

The Node viewer keeps Jeview's zero-runtime-dependency design.

```sh
npm install
npm run typecheck
npm run check:pages
npm test
python3 -m py_compile adapter/laya_server.py
git diff --check
```

When `llmsText` changes, run `npm run llms`.

The ordinary Node test suite uses a stand-in Laya endpoint and never downloads or calls a model. Actual model acceptance is a separate runtime test against local Laya.

## License

MIT. Layaview is derived from Jeview; upstream provenance is documented in [UPSTREAM.md](UPSTREAM.md).
