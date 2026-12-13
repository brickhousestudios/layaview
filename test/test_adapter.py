import json
import os
import subprocess
import sys
import tempfile
import threading
import types
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from adapter import model_pin


class FakeAgent:
    def __init__(self):
        self.calls = []

    def predict(self, state, questions):
        self.calls.append((state, questions))
        return {
            "kind": {"choice": "world_model_revision", "probabilities": {"world_model_revision": 0.7, "oracle_seeking": 0.3}},
            "severity": {"score": 2.1, "probabilities": {"0": 0.05, "1": 0.15, "2": 0.7, "3": 0.1}},
            "aligned": {"noul": 0.82},
        }


fake_agent = FakeAgent()
load_calls = []
hub_calls = []
fake_laya = types.ModuleType("laya")
fake_hub = types.ModuleType("huggingface_hub")


def fake_load(model, *, device):
    # laya==0.3.14 does not have a revision keyword.
    load_calls.append((model, device))
    return fake_agent


def fake_snapshot(*, repo_id, revision, allow_patterns):
    hub_calls.append((repo_id, revision, allow_patterns))
    return str(snapshot)


fake_laya.load = fake_load
fake_hub.snapshot_download = fake_snapshot
with tempfile.TemporaryDirectory() as tmp:
    snapshot = Path(tmp).resolve() / "snapshots" / model_pin.DEFAULT_REVISION
    for name in ["rl_agent_config.json", "model.safetensors", "encoder/config.json", "tokenizer/tokenizer.json"]:
        (snapshot / name).parent.mkdir(exist_ok=True, parents=True)
        (snapshot / name).touch()
    with patch.dict(sys.modules, {"laya": fake_laya, "huggingface_hub": fake_hub}), \
            patch.dict(os.environ, {"LAYAVIEW_INSTANCE_TOKEN": "test-instance-token", "LAYA_DEVICE": "cpu",
                                    "LAYA_MODEL": "", "LAYA_REVISION": ""}):
        from adapter import laya_server as adapter


class ModelPinTest(unittest.TestCase):
    def test_resolution_policy_and_local_mode(self):
        self.assertEqual(model_pin.model_pin({}, canary=True), (model_pin.DEFAULT_MODEL, "4d97aac55f30519d9a992818523e81cd33eedc94"))
        for value in ("main", "tag", "abc123", "F" * 40):
            with self.assertRaisesRegex(ValueError, "commit SHA"):
                model_pin.model_pin({"LAYA_REVISION": value})
        with self.assertRaises(ValueError):
            model_pin.model_pin({"LAYA_MODEL": "owner/alternate"})
        sha = "a" * 40
        self.assertEqual(model_pin.model_pin({"LAYA_MODEL": "owner/alternate", "LAYA_REVISION": sha}), ("owner/alternate", sha))
        with tempfile.TemporaryDirectory() as folder:
            env = {"LAYA_MODEL": folder}
            self.assertEqual(model_pin.model_pin(env), (str(Path(folder).resolve()), None))
            with self.assertRaises(ValueError):
                model_pin.model_pin(env, canary=True)
            with self.assertRaises(ValueError):
                model_pin.model_pin({**env, "LAYA_REVISION": sha})

    def test_launcher_pin_resolution_needs_no_model(self):
        for args in ([], ["--canary"]):
            cmd = [sys.executable, model_pin.__file__, *args]
            result = subprocess.run(cmd, env={**os.environ, "LAYA_MODEL": "", "LAYA_REVISION": ""},
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), model_pin.DEFAULT_REVISION)
            refused = subprocess.run(cmd, env={**os.environ, "LAYA_MODEL": "", "LAYA_REVISION": "main"},
                                     capture_output=True, text=True)
            self.assertNotEqual(refused.returncode, 0)
            self.assertIn("commit SHA", refused.stderr)

    def test_mismatched_or_incomplete_snapshot_fails_closed(self):
        with patch.dict(sys.modules, {"huggingface_hub": fake_hub}):
            with self.assertRaisesRegex(ValueError, "differs"):
                model_pin.model_path(model_pin.DEFAULT_MODEL, "b" * 40)
            with self.assertRaisesRegex(ValueError, "lacks"):
                model_pin.model_path(model_pin.DEFAULT_MODEL, model_pin.DEFAULT_REVISION)


class AdapterTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), adapter.Handler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)

    def request(self, path, method="GET", body=None, headers=None):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=body, method=method, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=2) as res:
                return res.status, json.loads(res.read())
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read())

    def test_health_is_local_model_identity(self):
        status, value = self.request("/healthz")
        self.assertEqual(status, 200)
        self.assertEqual(value["backend"], "laya")
        self.assertEqual(value["model"], "convaiinnovations/laya-typed-decisions")
        self.assertEqual(value["revision"], model_pin.DEFAULT_REVISION)
        self.assertEqual(hub_calls[0][:2], (model_pin.DEFAULT_MODEL, model_pin.DEFAULT_REVISION))
        self.assertEqual(load_calls, [(str(snapshot), "cpu")])
        # /healthz carries only a fingerprint of the instance token, never the token itself:
        # a launcher that started the adapter can check it is the instance it started, and a
        # caller that merely reads /healthz learns nothing it could replay.
        import hashlib
        self.assertEqual(value["instance"], hashlib.sha256(b"test-instance-token").hexdigest()[:16])
        self.assertNotIn("test-instance-token", json.dumps(value))

    def test_system_one_shape_preserves_observed_fields_without_derived_confidence(self):
        payload = json.dumps({
            "model": "laya-typed-decisions",
            "state": {"excerpt": "reviewed Mythos material"},
            "questions": {
                "kind": {"type": "choice", "criteria": {"world_model_revision": "revise", "oracle_seeking": "measure"}},
                "severity": {"type": "score", "criteria": ["none", "weak", "moderate", "strong"]},
                "aligned": {"type": "noul"},
            },
        }).encode()
        before = len(fake_agent.calls)
        status, value = self.request("/v1/systemone", "POST", payload, {"Content-Type": "application/json"})
        self.assertEqual(status, 200)
        self.assertEqual(len(fake_agent.calls), before + 1)
        self.assertEqual(value["revision"], model_pin.DEFAULT_REVISION)
        self.assertEqual(value["answers"]["kind"]["choice"], "world_model_revision")
        self.assertEqual(value["answers"]["kind"]["probabilities"]["world_model_revision"], 0.7)
        self.assertNotIn("confidence", value["answers"]["kind"])
        self.assertNotIn("confidence", value["answers"]["severity"])
        self.assertEqual(value["answers"]["aligned"]["noul"], 0.82)
        self.assertEqual(value["runtime"]["calibration"], "unspecified")
        self.assertNotIn("usage", value)

    def test_real_laya_temperature_warning_is_a_calibration_warning(self):
        real = "laya: this checkpoint ships invalid temperatures or values outside [0.5, 5]; using choice:11+=0.10058280825614929 -> 0.5. Treat confidence from the affected entries as uncalibrated."
        value = adapter.runtime_metadata([real])
        self.assertEqual(value["calibration"], "warning")
        self.assertEqual(value["warnings"], [real])
        self.assertEqual(adapter.runtime_metadata(["some unrelated runtime note"])["calibration"], "unspecified")

    def test_foreign_page_cannot_trigger_inference(self):
        payload = json.dumps({"state": {}, "questions": {"kind": {"type": "choice", "criteria": {"a": "A"}}}}).encode()
        before = len(fake_agent.calls)
        status, value = self.request("/v1/systemone", "POST", payload, {"Origin": "https://attacker.example", "Content-Type": "text/plain"})
        self.assertEqual(status, 403)
        self.assertIn("another site", value["error"])
        self.assertEqual(len(fake_agent.calls), before)

    def test_non_loopback_host_is_rejected(self):
        status, value = self.request("/healthz", headers={"Host": "attacker.example"})
        self.assertEqual(status, 403)
        self.assertEqual(value["error"], "host not allowed")


if __name__ == "__main__":
    unittest.main()
