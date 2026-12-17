#!/usr/bin/env python3
"""Read-only checks for the dedicated Ubuntu deployment. Never prints credentials."""

import argparse
import base64
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parent.parent
PROJECT = "task-manager"
# Only known application settings: unrelated empty environment variables are valid.
# The complete runtime schema is checked inside the image before migrations.
NON_EMPTY_APP_SETTINGS = (
    "TOTP_ENCRYPTION_KEY", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT",
    "FILE_STORAGE_DIR", "S3_ENDPOINT", "S3_REGION", "S3_BUCKET", "S3_ACCESS_KEY_ID",
    "S3_SECRET_ACCESS_KEY", "WEB_DIST", "MCP_WRITE_LIMIT_PER_MINUTE", "MCP_FILE_HOSTS",
    "TELEGRAM_BOT_TOKEN", "TELEGRAM_BOT_USERNAME", "TELEGRAM_API_URL", "TELEGRAM_PROXY_URL",
    "TELEGRAM_POLLING", "HELP_TOURS",
)


def run(*args):
    result = subprocess.run(args, cwd=ROOT, text=True, encoding="utf-8", capture_output=True, check=False)
    if result.returncode:
        # Compose diagnostics may contain interpolated configuration values.
        raise ValueError("Command failed: " + " ".join(args[:2]) + "; inspect the settings locally")
    return result.stdout


def require(condition, message):
    if not condition:
        raise ValueError(message)


def validate_app_settings(app):
    for name in NON_EMPTY_APP_SETTINGS:
        if name in app:
            require(isinstance(app[name], str) and len(app[name]) > 0,
                    name + " must be omitted instead of left empty")
    if "TELEGRAM_PROXY_URL" in app:
        try:
            proxy = urlsplit(app["TELEGRAM_PROXY_URL"])
            valid = proxy.scheme in ("http", "https") and bool(proxy.hostname)
            # Accessing port also validates its syntax and range.
            proxy.port
        except ValueError:
            valid = False
        require(valid, "TELEGRAM_PROXY_URL must be an absolute http:// or https:// proxy URL with a valid port")


def validate(config):
    services = config["services"]
    require(config.get("name") == PROJECT, "Unexpected Compose project name")
    require(set(services) == {"postgres", "storage-init", "app", "caddy"}, "Unexpected services")
    for name in ("postgres", "app", "storage-init"):
        require(not services[name].get("ports"), name + " must not publish host ports")
    for name, service in services.items():
        require(not service.get("privileged"), name + " must not be privileged")
        require(service.get("network_mode") != "host", name + " must not use host networking")
        require(not service.get("container_name"), "Do not set global container names")
        for volume in service.get("volumes", []):
            require("docker.sock" not in volume.get("source", ""), "Docker socket must not be mounted")
    for kind in ("networks", "volumes"):
        for item in config.get(kind, {}).values():
            require(not item.get("external"), "Do not share external " + kind)
            require(item.get("name", "").startswith(PROJECT + "_"), "Unexpected shared " + kind)

    database = services["postgres"]["environment"]
    app = services["app"]["environment"]
    validate_app_settings(app)
    for key in ("POSTGRES_PASSWORD", "TASKS_DB_PASSWORD"):
        require(bool(re.fullmatch(r"[a-fA-F0-9]{64}", database.get(key, ""))), key + " must be 64 hexadecimal characters")
    require(database["POSTGRES_PASSWORD"] != database["TASKS_DB_PASSWORD"], "Database passwords must differ")
    require("POSTGRES_PASSWORD" not in app and "POSTGRES_ADMIN_PASSWORD" not in app,
            "Application must not receive the database administrator password")
    require(app.get("DATABASE_URL") == "postgres://tasks:" + database["TASKS_DB_PASSWORD"] + "@postgres:5432/tasks",
            "Application must use its dedicated database role")
    try:
        key = base64.b64decode(app.get("TOTP_ENCRYPTION_KEY", ""), validate=True)
    except (ValueError, TypeError):
        key = b""
    require(len(key) == 32, "TOTP_ENCRYPTION_KEY must be the original source key (32 bytes, base64)")
    require(bool(app.get("VAPID_PUBLIC_KEY")) == bool(app.get("VAPID_PRIVATE_KEY")), "Supply both VAPID keys or omit both")
    domain = services["caddy"]["environment"].get("TASKS_DOMAIN", "")
    require(len(domain) <= 253 and len(domain.split(".")) >= 2 and all(
        re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", label)
        for label in domain.split(".")), "TASKS_DOMAIN must be a hostname without scheme, path or port")
    require(app.get("PUBLIC_URL") == "https://" + domain, "PUBLIC_URL must match the HTTPS domain")
    require(app.get("NODE_ENV") == "production" and app.get("FILE_STORAGE") == "local", "Unexpected app environment")
    for name in ("app", "caddy"):
        require(services[name].get("profiles") == ["serve"], name + " must require the serve profile")
    ports = services["caddy"].get("ports", [])
    require(len(ports) == 2 and {p["target"] for p in ports} == {80, 443}, "Only HTTP and HTTPS may be published")
    require(len({int(p["published"]) for p in ports}) == 2, "HTTP and HTTPS host ports must differ")
    for port in ports:
        require(port.get("protocol") == "tcp", "Unexpected published protocol")
        require(1024 <= int(port["published"]) <= 65535, "Use separate unprivileged ports")
        address = ipaddress.ip_address(port.get("host_ip", ""))
        require(address.version == 4 and address.is_private and not address.is_unspecified
                and not address.is_loopback and not address.is_link_local,
                "Bind Caddy to the server's specific LAN IPv4 address")
    return ports


def private_file(path):
    require(path.is_file(), "Missing private configuration file: " + str(path))
    if os.name == "posix":
        require(not stat.S_IMODE(path.stat().st_mode) & 0o077, "Restrict configuration file permissions to 600: " + str(path))
        require(not stat.S_IMODE(path.parent.stat().st_mode) & 0o077, "Restrict private directory permissions to 700: " + str(path.parent))


def check_host(ports):
    require(sys.platform.startswith("linux"), "Host checks must run on the Ubuntu server; use --config-only locally")
    ids = run("docker", "ps", "-q").split()
    containers = []
    if ids:
        template = ('{"name":{{json .Name}},"project":{{json (index .Config.Labels "com.docker.compose.project")}},'
                    '"ports":{{json .NetworkSettings.Ports}}}')
        containers = [json.loads(line) for line in run("docker", "inspect", "--format", template, *ids).splitlines()]
    for port in ports:
        own_binding = False
        for container in containers:
            for bindings in (container["ports"] or {}).values():
                for binding in bindings or []:
                    if binding["HostPort"] != port["published"]:
                        continue
                    if binding["HostIp"] not in ("0.0.0.0", "::", port["host_ip"]):
                        continue
                    require(container["project"] == PROJECT, "Port " + port["published"] + " is used by " + container["name"])
                    own_binding = True
        if not own_binding:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
                try:
                    probe.bind((port["host_ip"], int(port["published"])))
                except OSError:
                    raise ValueError("Cannot bind " + port["host_ip"] + ":" + port["published"] + "; address is missing or port is occupied") from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, default=ROOT / "deploy/private/stack.env")
    parser.add_argument("--config-only", action="store_true", help="Skip Ubuntu, bot and host-port checks")
    args = parser.parse_args()
    stack = args.env_file.resolve()
    private_file(stack)
    config = json.loads(run("docker", "compose", "--project-name", PROJECT, "--env-file", str(stack),
                            "-f", str(ROOT / "deploy/compose.yml"), "--profile", "serve", "config", "--format", "json"))
    # Compose resolves env_file paths relative to compose.yml.
    model = json.loads(run("docker", "compose", "--project-name", PROJECT, "--env-file", str(stack),
                           "-f", str(ROOT / "deploy/compose.yml"), "--profile", "serve", "config", "--no-env-resolution", "--format", "json"))
    for entry in model["services"]["app"]["env_file"]:
        private_file(Path(entry["path"]))
    ports = validate(config)
    if not args.config_only:
        check_host(ports)
    print("OK: dedicated project, private database, credentials and HTTP/HTTPS configuration")
    print("Host checks: " + ("SKIPPED (--config-only)" if args.config_only else "OK; Caddy ports available or owned by this project"))
    print("The image checks the complete application schema again before migrations; preflight does not run the application")
    print("Not checked: DNS, router forwarding, public reachability, source key equality, migrated data or bot replies")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, json.JSONDecodeError) as error:
        print("FAIL: " + str(error), file=sys.stderr)
        sys.exit(1)
