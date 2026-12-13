"""Model identity shared by direct adapters, stack launches and the real canary."""

from __future__ import annotations

import os
from pathlib import Path
import re
import sys

DEFAULT_MODEL = "convaiinnovations/laya-typed-decisions"
DEFAULT_REVISION = Path(__file__).with_name("model-revision.txt").read_text().strip()


def model_pin(env, *, canary=False) -> tuple[str, str | None]:
    model = env.get("LAYA_MODEL", "").strip() or DEFAULT_MODEL
    revision = env.get("LAYA_REVISION", "").strip()
    if model.startswith(("/", ".", "~")):
        if canary or revision:
            raise ValueError("a local directory cannot certify a Hub revision")
        folder = Path(model).expanduser().resolve()
        if not folder.is_dir():
            raise ValueError("local LAYA_MODEL directory not found")
        return str(folder), None
    if not revision and model == DEFAULT_MODEL:
        revision = DEFAULT_REVISION
    if not re.fullmatch("[0-9a-f]{40}", revision):
        raise ValueError("set LAYA_REVISION to a full lowercase Hugging Face commit SHA")
    return model, revision


def model_path(model: str, revision: str | None) -> str:
    if revision is None:
        return model
    # laya 0.3.14's load() does not accept revision. Resolve the same file set
    # it uses, verify the immutable cache path, and give it only that directory.
    from huggingface_hub import snapshot_download

    snapshot = Path(snapshot_download(
        repo_id=model, revision=revision,
        allow_patterns=["rl_agent_config.json", "model.safetensors", "tokenizer/*", "encoder/*"],
    )).resolve()
    if snapshot.name != revision or snapshot.parent.name != "snapshots":
        raise ValueError("resolved snapshot differs from the requested revision")
    # Laya can otherwise fall back to fetching an encoder or tokenizer by name.
    for name in ("rl_agent_config.json", "model.safetensors", "encoder/config.json", "tokenizer/tokenizer.json"):
        if not (snapshot / name).is_file():
            raise ValueError(f"pinned Laya snapshot lacks {name}")
    return str(snapshot)


if __name__ == "__main__":
    try:
        _, revision = model_pin(os.environ, canary="--canary" in sys.argv)
        print(revision or "")
    except ValueError as exc:
        raise SystemExit(f"Layaview: {exc}") from exc
