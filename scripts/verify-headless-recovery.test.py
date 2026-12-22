#!/usr/bin/env python3
import importlib.util
import json
import sys
import unittest
from pathlib import Path


sys.dont_write_bytecode = True
SPEC = importlib.util.spec_from_file_location(
    "verify_headless_recovery",
    Path(__file__).with_name("verify-headless-recovery.py"),
)
verifier = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(verifier)


class ResponseParserTests(unittest.TestCase):
    def test_waits_for_complete_multibyte_character_and_line(self):
        encoded = (
            json.dumps(
                {"jsonrpc": "2.0", "id": 7, "result": {"text": "iPhone 13 mini · Safari"}},
                ensure_ascii=False,
            ).encode()
            + b"\n"
        )
        split = encoded.index("·".encode()) + 1
        self.assertIsNone(verifier.response_for_id(encoded[:split], 7))
        response = verifier.response_for_id(encoded, 7)
        self.assertEqual(response["result"]["text"], "iPhone 13 mini · Safari")

    def test_finds_matching_response_on_a_later_line(self):
        data = b'{"jsonrpc":"2.0","id":1,"result":{}}\n{"jsonrpc":"2.0","id":2,"result":{"ok":true}}\n'
        response = verifier.response_for_id(data, 2)
        self.assertEqual(response["result"], {"ok": True})

    def test_accepts_a_complete_response_without_a_newline(self):
        response = verifier.response_for_id(b'{"jsonrpc":"2.0","id":3,"result":{}}', 3)
        self.assertEqual(response["id"], 3)

    def test_ignores_an_incomplete_response(self):
        self.assertIsNone(verifier.response_for_id(b'{"jsonrpc":"2.0","id":', 4))

    def test_termination_bypasses_inspector_retries(self):
        class InterruptedInspector:
            calls = 0

            def raw(self, *args, **kwargs):
                self.calls += 1
                raise verifier.Termination("terminated by signal 15")

        instance = object.__new__(verifier.Verifier)
        instance.processes = {}
        instance.inspector = InterruptedInspector()
        instance.fail_on_engine_network = lambda: None
        with self.assertRaises(verifier.Termination):
            instance.wait_for(lambda response: True, "interrupted", timeout=0.01)
        self.assertEqual(instance.inspector.calls, 1)


if __name__ == "__main__":
    unittest.main()
