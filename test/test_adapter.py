import importlib.util
import json
import sys
import threading
import types
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path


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
fake_laya = types.ModuleType("laya")
def fake_load(model, **kwargs):
    load_calls.append((model, kwargs))
    return fake_agent
fake_laya.load = fake_load
sys.modules["laya"] = fake_laya
import os
os.environ["LAYAVIEW_INSTANCE_TOKEN"] = "test-instance-token"
os.environ["LAYA_REVISION"] = "deadbeef1234"

module_path = Path(__file__).resolve().parents[1] / "adapter" / "laya_server.py"
spec = importlib.util.spec_from_file_location("layaview_laya_adapter_test", module_path)
adapter = importlib.util.module_from_spec(spec)
assert spec and spec.loader
spec.loader.exec_module(adapter)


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
        self.assertEqual(value["revision"], "deadbeef1234")
        self.assertEqual(load_calls[-1], ("convaiinnovations/laya-typed-decisions", {"device": "cpu", "revision": "deadbeef1234"}))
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
