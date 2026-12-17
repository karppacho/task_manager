"""Regression checks using synthetic settings; no Docker daemon or database is used."""
import base64
import copy
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("deploy_preflight", ROOT / "deploy/preflight.py")
preflight = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preflight)
NODE_SCHEMA = """
import { ConfigSchema } from './apps/server/src/config.ts';
let input = '';
for await (const part of process.stdin) input += part;
const parsed = ConfigSchema.safeParse(JSON.parse(input));
console.log(JSON.stringify({ok: parsed.success, keys: Object.keys(ConfigSchema.shape)}));
"""


class PreflightTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # config only parses local templates; no pull, build, run or daemon call.
        env = dict(os.environ, TASKS_DOMAIN="audit.example.org", TASKS_BIND_IP="10.0.0.10",
                   TASKS_HTTP_PORT="18080", TASKS_HTTPS_PORT="18443", TASKS_IMAGE_TAG="audit",
                   POSTGRES_ADMIN_PASSWORD="a" * 64, TASKS_DB_PASSWORD="b" * 64,
                   TASKS_APP_ENV_FILE="./app.env.example")
        result = subprocess.run(
            ["docker", "compose", "--env-file", "deploy/.env.example", "-f", "deploy/compose.yml",
             "--profile", "serve", "config", "--format", "json"],
            cwd=ROOT, env=env, capture_output=True, text=True, encoding="utf-8", check=True,
        )
        cls.config = json.loads(result.stdout)
        cls.config["services"]["app"]["environment"]["TOTP_ENCRYPTION_KEY"] = base64.b64encode(b"a" * 32).decode()
        cls.config_keys = cls.schema(cls.config["services"]["app"]["environment"])["keys"]

    @staticmethod
    def schema(app):
        result = subprocess.run(["node", "--input-type=module", "-e", NODE_SCHEMA], input=json.dumps(app),
                                cwd=ROOT, text=True, capture_output=True, encoding="utf-8", check=True)
        return json.loads(result.stdout)

    def with_values(self, **values):
        config = copy.deepcopy(self.config)
        config["services"]["app"]["environment"].update(values)
        return config

    def test_generated_settings_pass_deployment_and_real_schema(self):
        preflight.validate(self.config)
        self.assertTrue(self.schema(self.config["services"]["app"]["environment"])["ok"])

    def test_empty_known_settings_are_rejected_before_start(self):
        cases = [
            {"VAPID_PUBLIC_KEY": "", "VAPID_PRIVATE_KEY": ""},
            {"TELEGRAM_PROXY_URL": ""}, {"TELEGRAM_API_URL": ""},
            {"TELEGRAM_BOT_TOKEN": ""}, {"S3_ENDPOINT": ""},
            {"MCP_WRITE_LIMIT_PER_MINUTE": ""}, {"HELP_TOURS": ""},
        ]
        for values in cases:
            with self.subTest(fields=list(values)):
                config = self.with_values(**values)
                with self.assertRaises(ValueError):
                    preflight.validate(config)
                self.assertFalse(self.schema(config["services"]["app"]["environment"])["ok"])

    def test_invalid_proxy_matches_real_schema_and_does_not_expose_credentials(self):
        for url in ("socks5://name:private-test-value@proxy.example.org:1080", "not-a-url",
                    "https://", "http://proxy.example.org:bad", "http://proxy.example.org:65536"):
            with self.subTest(url=url):
                config = self.with_values(TELEGRAM_PROXY_URL=url)
                with self.assertRaises(ValueError) as error:
                    preflight.validate(config)
                self.assertNotIn("private-test-value", str(error.exception))
                if "@" in url:
                    self.assertNotIn(url, str(error.exception))
                self.assertFalse(self.schema(config["services"]["app"]["environment"])["ok"])

    def test_supported_proxy_and_boolean_settings_still_pass(self):
        for url in ("http://proxy.example.org:8080", "https://name:password@proxy.example.org:443",
                    "http://[::1]:8080"):
            config = self.with_values(TELEGRAM_PROXY_URL=url, TELEGRAM_POLLING="0", HELP_TOURS="1")
            with self.subTest(url=url):
                preflight.validate(config)
                self.assertTrue(self.schema(config["services"]["app"]["environment"])["ok"])

    def test_unknown_empty_variable_does_not_change_application_contract(self):
        config = self.with_values(UNRELATED_DEPLOY_SETTING="")
        preflight.validate(config)
        self.assertTrue(self.schema(config["services"]["app"]["environment"])["ok"])

    def runtime_env(self, values):
        env = {name: value for name, value in os.environ.items() if name not in self.config_keys}
        env.update(self.config["services"]["app"]["environment"])
        env.update(values)
        return env

    def test_full_schema_guard_rejects_additional_errors_without_values(self):
        for values in ({"HELP_TOURS": "private-invalid-value"},
                       {"MCP_WRITE_LIMIT_PER_MINUTE": "-1"},
                       {"TELEGRAM_API_URL": "private-invalid-value"}):
            with self.subTest(fields=list(values)):
                result = subprocess.run(["node", "deploy/check-app-env.mjs"], cwd=ROOT,
                                        env=self.runtime_env(values), capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(next(iter(values)), result.stderr)
                self.assertNotIn("private-invalid-value", result.stdout + result.stderr)

    def test_real_image_command_cannot_migrate_before_schema_validation(self):
        bash = shutil.which("bash")
        git_bash = Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Git/bin/bash.exe"
        if os.name == "nt" and git_bash.is_file():
            bash = str(git_bash)
        self.assertIsNotNone(bash, "A POSIX shell is required for the image command regression")
        lines = (ROOT / "Dockerfile").read_text(encoding="utf-8").splitlines()
        command = json.loads(next(line[4:] for line in lines if line.startswith("CMD ")))[2]
        with tempfile.TemporaryDirectory(prefix="taskmanager-deploy-env-") as directory:
            temp = Path(directory)
            npm = temp / "npm"
            npm.write_text('#!/bin/sh\nprintf "%s\\n" "$*" >> "$AUDIT_NPM_LOG"\n', encoding="utf-8")
            npm.chmod(0o700)
            log = temp / "npm-calls.txt"
            env = self.runtime_env({"HELP_TOURS": "invalid"})
            env["PATH"] = str(temp) + os.pathsep + env["PATH"]
            env["AUDIT_NPM_LOG"] = log.as_posix()
            failed = subprocess.run([bash, "-c", command], cwd=ROOT, env=env, capture_output=True, text=True)
            self.assertNotEqual(failed.returncode, 0)
            self.assertIn("HELP_TOURS", failed.stderr)
            self.assertFalse(log.exists(), "Invalid env must never invoke npm or migrations")
            env["HELP_TOURS"] = "1"
            passed = subprocess.run([bash, "-c", command], cwd=ROOT, env=env, capture_output=True, text=True)
            self.assertEqual(passed.returncode, 0, passed.stderr)
            self.assertEqual(log.read_text().splitlines(), [
                "run db:migrate -w apps/server", "run db:seed -w apps/server", "start -w apps/server",
            ])


if __name__ == "__main__":
    unittest.main()
