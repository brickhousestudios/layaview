# Laya adapter

Layaview keeps model inference outside the Node viewer. This small loopback service loads one local Laya model and exposes the System One-shaped endpoint Layaview expects.

Default model: `convaiinnovations/laya-typed-decisions`

Default endpoint: `http://127.0.0.1:4778/v1/systemone`

The adapter accepts `{ "model": "...", "state": ..., "questions": {...} }` and returns `{ "model": "...", "answers": {...} }`.

Layaview adds `events` and owns trigger/branch visualization. The adapter does not receive `Layaview-*` headers.

## Local environment

Use Python 3.10 or newer; Laya 0.3.14 will not install on the macOS system Python 3.9. A compatible local setup is:

```sh
uv venv .venv --python 3.11
uv pip install --python .venv/bin/python torch==2.2.2 --index-url https://download.pytorch.org/whl/cpu
uv pip install --python .venv/bin/python -r adapter/requirements.txt
```

The pinned set lives in [requirements.txt](requirements.txt); torch is installed separately first so it comes from the CPU wheel index.

The adapter loads `convaiinnovations/laya-typed-decisions` from Hugging Face (override with `LAYA_MODEL`). No revision is pinned by default: set `LAYA_REVISION=<commit-sha>` (or point `LAYA_MODEL` at a local model directory) before relying on the adapter's answers. Note that the default checkpoint emits a temperature-clamping warning for `choice:11+`, which the adapter surfaces in `/healthz` and responses as `runtime.calibration: "warning"`.

Run directly:

```sh
.venv/bin/python adapter/laya_server.py
```

The service binds only to `127.0.0.1`.


## Real-model acceptance

The ordinary test suite never downloads or runs model weights. Run the explicit acceptance canary when validating the local inference path:

```sh
scripts/real-laya-canary.sh
```

The canary starts a temporary loopback Laya adapter and LayaView instance, sends a real typed-decision request through LayaView, verifies that the model identity and answers came from the loaded Laya checkpoint, reads the stored SQLite record back, checks the private `0700`/ `0600` persistence permissions, and then shuts the temporary processes down.

Set `LAYAVIEW_CANARY_KEEP=1` to keep its temporary logs/database for inspection. The model cache defaults to `${XDG_CACHE_HOME:-$HOME/.cache}/huggingface` (override with `HF_HOME`).
