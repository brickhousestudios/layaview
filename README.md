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

### Check your setup first: doctor and shots

You do not have to start the model to find out whether your setup works. The doctor checks everything without loading, importing or calling it:

```sh
npm run doctor            # or ./scripts/doctor.sh, which also works when Node is too old
npm run doctor -- --json  # machine-readable; exits 1 when a check fails
```

It checks Node, Python, the adapter packages against their pins, whether `LAYA_REVISION` is pinned (and prints the `export LAYA_REVISION=...` line for the revision already in your cache), whether the model is in the local Hugging Face cache, what holds ports 4777 and 4778, whether either port answers beyond loopback, Tailscale Funnel, and the data folder and database permissions. Each check says pass, warn or fail, what is wrong, and the exact fix.

The shots fix what is safe to fix and never delete anything:

```sh
npm run shots                         # show what would change (changes nothing)
npm run shots -- --apply              # make the data folder 0700 and the database and backups 0600
npm run shots -- --apply --install    # also create ./.venv and install the pinned adapter packages
```

Both launchers run a guard before they start. It refuses a non-loopback bind (`--host 0.0.0.0` and friends), a Tailscale Funnel in front of the ports, and a data folder other users can read. `scripts/run-layaview.sh` also refuses adapter packages off their pins; set `LAYAVIEW_ALLOW_UNPINNED=1` to start anyway with a warning.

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

### Reset

The viewer's Layout menu has **Reset view**, which puts this browser's layout, filters and moved questions back to their defaults, and **Clear recorded history**, which asks you to confirm, backs the whole database up to `backups/` in the data folder (mode `0600`), and then clears the recorded calls. Call ids keep counting up, so an old event id never names a new call. Programs can do the same with `POST /_/api/reset` and `{ "confirm": "clear-history" }`; requests from any other origin are refused.

### Save image and Crop

**Save image** (the camera button) downloads the map as it is now as a PNG. **Crop** freezes the map and lets you draw a box over it, then saves just that part. From the keyboard: arrow keys move the box, Shift with the arrows resizes it, Alt makes each step one pixel, Enter saves, Escape cancels. Files are named `layaview-YYYYMMDD-HHMMSS.png` (`layaview-crop-…` for a crop); they are downloads, never uploads, and your browser never overwrites an existing file.

Every image carries its own text twin: a plain-text description of what it shows and the same as JSON (`layaview.view/1`: run, zoom, layout, every visible question with its answers and probabilities), stored inside the PNG. A model, a script or a screen reader can read what the picture shows without vision; `layaview_read_image` in the MCP server reads it back.

### Accessibility

Everything works from the keyboard: Tab reaches every control with a visible focus ring, the map pans with the arrow keys and zooms with + and − (0 fits it again), the run menu takes the arrow keys, and Escape closes what is open and returns focus to where you were. Screen readers hear what the map shows (the same description as the text twin), plus what Save image, Crop, copying and clearing did. The viewer follows your reduced-motion and higher-contrast settings. `npm run doctor` reports text coverage: the share of controls and view elements with words a screen reader or agent can read. It is 100%, and a test keeps it there.

### For agents: MCP and WebMCP

`npm run mcp` (or `node mcp/server.ts`) starts a dependency-free MCP server over stdio with five tools: `layaview_doctor`, `layaview_guard`, `layaview_shots_plan`, `layaview_shots_apply`, which changes nothing unless called with `confirm: true`, and `layaview_read_image`, which reads the description inside an image Layaview saved. Register it with your agent, for example `claude mcp add layaview -- node /path/to/layaview/mcp/server.ts`.

**WebMCP (experimental):** in a browser that offers `navigator.modelContext`, the viewer page registers tools for an agent in that browser: list recent calls, search calls, read one call, describe the view (what the map shows, as words and JSON, whole or a region), take a screenshot (the PNG with the same description, so an agent never needs vision), reset the view, and clear history (only with `confirm: "clear-history"`, with the same backup and origin checks). They call the viewer's own API and the page, nothing else. Browsers without WebMCP are unaffected. The WebMCP API is still a draft and may change.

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

Calls are stored in `layaview.sqlite` under the selected data directory. The data directory is mode `0700` and the database is mode `0600`. Clearing history keeps a backup in `backups/` beside it, `0700` and `0600` as well; delete old backups yourself when you no longer want them. Clearing is refused unless the request comes from the viewer's own origin or a program on this machine.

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
npm run test:python
python3 -m py_compile adapter/laya_server.py
git diff --check
```

When `llmsText` changes, run `npm run llms`.

The ordinary Node test suite uses a stand-in Laya endpoint and never downloads or calls a model. Actual model acceptance is a separate runtime test against local Laya.

## License

MIT. Layaview is derived from Jeview; upstream provenance is documented in [UPSTREAM.md](UPSTREAM.md).
