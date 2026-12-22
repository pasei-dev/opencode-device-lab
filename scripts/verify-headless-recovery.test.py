#!/usr/bin/env python3
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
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
        text = "No Simulator set up · Set up iOS"
        encoded = (
            json.dumps(
                {"jsonrpc": "2.0", "id": 7, "result": {"text": text}},
                ensure_ascii=False,
            ).encode()
            + b"\n"
        )
        split = encoded.index("·".encode()) + 1
        self.assertIsNone(verifier.response_for_id(encoded[:split], 7))
        response = verifier.response_for_id(encoded, 7)
        self.assertEqual(response["result"]["text"], text)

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


class IOSControlTests(unittest.TestCase):
    def response(self, include_setup=True):
        elements = [
            {"key": "plugin-device-lab-simulation"},
            {"key": "device-lab-ios-device", "text": "No Simulator set up"},
            {
                "key": "device-lab-mode",
                "label": "Apple Simulator, selected",
                "focusable": True,
            },
            {
                "key": "guidance",
                "text": (
                    "Apple Simulator is optional. Choose Set up iOS in Device Lab or "
                    "ask the agent to install a Simulator. Device emulation needs no "
                    "iOS download."
                ),
            },
        ]
        if include_setup:
            elements.append({"key": "device-lab-setup-ios", "label": "Set up iOS"})
        return {"result": {"tree": {"elements": elements}}}

    def test_accepts_empty_inventory_controls_and_exact_guidance(self):
        instance = object.__new__(verifier.Verifier)
        self.assertTrue(instance.ios_ready(self.response()))

    def test_requires_the_setup_control(self):
        instance = object.__new__(verifier.Verifier)
        self.assertFalse(instance.ios_ready(self.response(include_setup=False)))


class SimulatorFakeTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        root = Path(self.directory.name)
        self.executable = root / "fake-xcrun"
        self.log = root / "simctl-calls.log"
        verifier.write_fake_xcrun(self.executable)

    def run_fake(self, *args):
        env = os.environ.copy()
        env["DEVICE_LAB_SIMCTL_LOG"] = str(self.log)
        return subprocess.run(
            [str(self.executable), *args],
            capture_output=True,
            text=True,
            env=env,
            timeout=5,
        )

    def test_inventory_commands_return_empty_json(self):
        cases = [
            (("simctl", "list", "devices", "available", "--json"), {"devices": {}}),
            (("simctl", "list", "runtimes", "--json"), {"runtimes": []}),
            (("simctl", "list", "devicetypes", "--json"), {"devicetypes": []}),
        ]
        for args, expected in cases:
            with self.subTest(args=args):
                result = self.run_fake(*args)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout), expected)

    def test_non_inventory_commands_are_rejected(self):
        cases = [
            ("simctl", "list", "devices", "booted"),
            ("simctl", "list", "devices", "available"),
            ("simctl", "list", "runtimes"),
            ("simctl", "list", "devicetypes"),
            ("simctl", "create", "Device Lab", "type", "runtime"),
            ("simctl", "boot", "123e4567-e89b-42d3-a456-426614174000"),
            ("other", "list", "runtimes", "--json"),
        ]
        for args in cases:
            with self.subTest(args=args):
                self.assertNotEqual(self.run_fake(*args).returncode, 0)


class DevelopmentLaunchTests(unittest.TestCase):
    def test_start_app_preserves_the_development_plugin_dir(self):
        class FakeProcess:
            def poll(self):
                return None

        class FakeInspector:
            def raw(self, method, timeout=30):
                return {"result": {"tree": {"elements": []}}}

            def save_response(self, name, response):
                pass

        instance = object.__new__(verifier.Verifier)
        instance.app = Path("/test/OpenCode")
        instance.api_origin = "http://127.0.0.1:12345"
        instance.rune_dir = Path("/test/rune")
        instance.run_dir = Path("/test/run")
        instance.processes = {}
        instance.inspector = FakeInspector()
        instance.fail_on_engine_network = lambda: None
        instance.log = lambda message: None
        captured = {}

        def start_process(name, arguments, cwd):
            captured["arguments"] = arguments
            return FakeProcess()

        instance.start_process = start_process
        instance.start_app()
        arguments = captured["arguments"]
        self.assertEqual(arguments.count("--plugin-dir"), 1)
        self.assertEqual(
            arguments[arguments.index("--plugin-dir") + 1], instance.rune_dir
        )


if __name__ == "__main__":
    unittest.main()
