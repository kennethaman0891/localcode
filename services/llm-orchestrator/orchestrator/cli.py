"""CLI for validating, starting, inspecting, and stopping the LLM orchestrator."""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import click
import httpx
import psutil
import uvicorn
from pydantic import ValidationError

from orchestrator.config import (
    GlobalConfig,
    is_loopback_host,
    load_and_validate_config,
    validate_config,
)
from orchestrator.proxy import create_app


def _probe_host_for_url(host: str) -> str:
    """Normalize a bind host into a valid URL host literal for local HTTP probes."""
    h = host.strip()
    if h.startswith("[") and h.endswith("]"):
        inner = h[1:-1]
        if inner == "::":
            return "[::1]"
        return h
    if h == "0.0.0.0":
        return "127.0.0.1"
    if h == "::":
        return "[::1]"
    if ":" in h:
        return f"[{h}]"
    return h


def _state_paths(log_dir: Path) -> tuple[Path, Path, Path]:
    return (
        log_dir / "orchestrator.pid",
        log_dir / "runtime.json",
        log_dir / "orchestrator.log",
    )


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except ProcessLookupError:
        return False


def _kill_recorded_children(log_dir: Path) -> None:
    """Force-kill recorded backend child process groups (verifying create_time)."""
    children_path = log_dir / "children.json"
    if not children_path.exists():
        return
    try:
        records = json.loads(children_path.read_text(encoding="utf-8"))
    except Exception:
        records = []
    for rec in records if isinstance(records, list) else []:
        pid = rec.get("pid")
        pgid = rec.get("pgid")
        recorded_ctime = rec.get("create_time")
        if not isinstance(pid, int) or not isinstance(pgid, int):
            continue
        try:
            proc = psutil.Process(pid)
            if recorded_ctime is not None and abs(proc.create_time() - float(recorded_ctime)) >= 2.0:
                continue
            os.killpg(pgid, signal.SIGKILL)
        except (psutil.NoSuchProcess, psutil.AccessDenied, ProcessLookupError, PermissionError, ValueError):
            continue
    try:
        children_path.write_text("[]", encoding="utf-8")
    except OSError:
        pass


def _read_pid(pid_file: Path) -> int | None:
    if not pid_file.exists():
        return None
    try:
        return int(pid_file.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None


def _write_atomic(path: Path, content: str) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(content, encoding="utf-8")
    os.replace(tmp, path)


@click.group()
@click.option(
    "-c",
    "--config",
    "config_path",
    default="config/models.yaml",
    envvar="ORCHESTRATOR_CONFIG",
    show_default=True,
    help="Path to declarative models YAML config.",
)
@click.pass_context
def main(ctx: click.Context, config_path: str) -> None:
    """Local LLM orchestration layer for vllm-mlx and llama-server."""
    ctx.ensure_object(dict)
    ctx.obj["config_path"] = config_path


def _resolve_config_path(ctx: click.Context, config_override: str | None) -> str:
    return config_override or ctx.obj["config_path"]


@main.command()
@click.option("-c", "--config", "config_override", default=None, help="Path to YAML config.")
@click.option("--strict", is_flag=True, help="Treat warnings as validation errors.")
@click.option("--json", "as_json", is_flag=True, help="Output validation report as JSON.")
@click.pass_context
def validate(ctx: click.Context, config_override: str | None, strict: bool, as_json: bool) -> None:
    """Validate config schema, memory budgets, port bindings, and host environment."""
    config_path = _resolve_config_path(ctx, config_override)
    cfg, report = load_and_validate_config(config_path, check_environment=True)
    ok = report.ok and (not strict or len(report.warnings) == 0)

    if as_json:
        payload = report.to_dict()
        payload["ok"] = ok
        click.echo(json.dumps(payload, indent=2))
        sys.exit(0 if ok else 1)

    if cfg is not None:
        g = cfg.global_config
        click.echo(
            f"Config: {config_path} | proxy=http://{g.proxy_host}:{g.proxy_port} | "
            f"ceiling={g.memory_ceiling_gb:.1f} GB (os_reserve={g.os_reserve_gb:.1f} GB) | "
            f"models={len(cfg.models)} routes={len(cfg.routes)}"
        )

    for err in report.errors:
        click.secho(f"ERROR: {err}", fg="red", err=True)
    for warn in report.warnings:
        click.secho(f"WARN:  {warn}", fg="yellow", err=True)

    if ok:
        click.secho("Validation passed.", fg="green")
        sys.exit(0)
    click.secho("Validation failed.", fg="red", err=True)
    sys.exit(1)


@main.command()
@click.option("-c", "--config", "config_override", default=None, help="Path to YAML config.")
@click.option("-d", "--daemon", is_flag=True, help="Run detached in the background.")
@click.option("--host", default=None, help="Override proxy_host (must be loopback unless allowed).")
@click.option("--port", default=None, type=int, help="Override proxy_port.")
@click.pass_context
def start(ctx: click.Context, config_override: str | None, daemon: bool, host: str | None, port: int | None) -> None:
    """Start the memory-aware supervisor and unified routing proxy."""
    config_path = str(Path(_resolve_config_path(ctx, config_override)).expanduser().resolve())
    cfg, report = load_and_validate_config(config_path, check_environment=False)
    if cfg is None or not report.ok:
        for err in report.errors:
            click.secho(f"ERROR: {err}", fg="red", err=True)
        sys.exit(1)

    bind_host = host if host is not None else cfg.global_config.proxy_host
    bind_port = port if port is not None else cfg.global_config.proxy_port
    if not is_loopback_host(bind_host) and not cfg.global_config.allow_non_loopback:
        click.secho(
            f"ERROR: --host '{bind_host}' is non-loopback. "
            "Bind to 127.0.0.1 or set allow_non_loopback: true in config.",
            fg="red",
            err=True,
        )
        sys.exit(1)
    if host is not None or port is not None:
        try:
            cfg.global_config = GlobalConfig.model_validate(
                {
                    **cfg.global_config.model_dump(),
                    "proxy_host": bind_host,
                    "proxy_port": bind_port,
                }
            )
        except ValidationError as exc:
            for err in exc.errors():
                loc = ".".join(str(part) for part in err["loc"])
                click.secho(f"ERROR: {loc}: {err['msg']}", fg="red", err=True)
            sys.exit(1)
        recheck = validate_config(cfg, check_environment=False)
        if not recheck.ok:
            for err in recheck.errors:
                click.secho(f"ERROR: {err}", fg="red", err=True)
            sys.exit(1)

    log_dir = cfg.global_config.log_dir
    log_dir.mkdir(parents=True, exist_ok=True)
    pid_file, runtime_file, log_file = _state_paths(log_dir)

    existing_pid = _read_pid(pid_file)
    if existing_pid is not None:
        if _pid_alive(existing_pid):
            click.secho(
                f"Orchestrator is already running (PID {existing_pid}). Use 'orchestrator stop' first.",
                fg="red",
                err=True,
            )
            sys.exit(1)
        click.secho(f"Removing stale PID file for dead PID {existing_pid}.", fg="yellow", err=True)
        pid_file.unlink(missing_ok=True)

    if daemon:
        cmd = [
            sys.executable,
            "-m",
            "orchestrator.cli",
            "-c",
            config_path,
            "start",
            "--host",
            bind_host,
            "--port",
            str(bind_port),
        ]
        with open(log_file, "ab") as lf:
            proc = subprocess.Popen(
                cmd,
                stdout=lf,
                stderr=lf,
                start_new_session=True,
            )

        probe_host = _probe_host_for_url(bind_host)
        status_url = f"http://{probe_host}:{bind_port}/orchestrator/status"
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                click.secho(
                    f"Daemon exited immediately with code {proc.returncode}. Check {log_file}",
                    fg="red",
                    err=True,
                )
                sys.exit(1)
            try:
                r = httpx.get(status_url, timeout=1.0)
                if r.status_code == 200:
                    click.secho(
                        f"Orchestrator started in background (PID {proc.pid}) at http://{bind_host}:{bind_port}",
                        fg="green",
                    )
                    sys.exit(0)
            except Exception:
                pass
            time.sleep(0.2)

        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    pass
        click.secho(
            f"Timed out waiting for orchestrator daemon on {status_url}. Check {log_file}",
            fg="red",
            err=True,
        )
        sys.exit(1)

    # Foreground server
    _write_atomic(pid_file, f"{os.getpid()}\n")
    _write_atomic(
        runtime_file,
        json.dumps(
            {
                "pid": os.getpid(),
                "host": bind_host,
                "port": bind_port,
                "config_path": config_path,
                "started_at": datetime.now(timezone.utc).isoformat(),
            },
            indent=2,
        ),
    )

    app = create_app(cfg)
    try:
        uvicorn.run(app, host=bind_host, port=bind_port, log_level="info")
    finally:
        if _read_pid(pid_file) == os.getpid():
            pid_file.unlink(missing_ok=True)
            runtime_file.unlink(missing_ok=True)


@main.command()
@click.option("-c", "--config", "config_override", default=None, help="Path to YAML config.")
@click.option("--json", "as_json", is_flag=True, help="Output raw status JSON.")
@click.pass_context
def status(ctx: click.Context, config_override: str | None, as_json: bool) -> None:
    """Pretty-print live orchestrator memory, models, and concurrency state."""
    config_path = _resolve_config_path(ctx, config_override)
    cfg, _ = load_and_validate_config(config_path, check_environment=False)

    host = "127.0.0.1"
    port = 8400
    if cfg is not None:
        host = cfg.global_config.proxy_host
        port = cfg.global_config.proxy_port
        _, runtime_file, _ = _state_paths(cfg.global_config.log_dir)
        if runtime_file.exists():
            try:
                rt = json.loads(runtime_file.read_text(encoding="utf-8"))
                host = rt.get("host", host)
                port = int(rt.get("port", port))
            except Exception:
                pass

    probe_host = _probe_host_for_url(host)
    url = f"http://{probe_host}:{port}/orchestrator/status"
    try:
        resp = httpx.get(url, timeout=3.0)
        resp.raise_for_status()
        data = resp.json()
    except Exception as exc:
        click.secho(f"Orchestrator not reachable at {url}: {exc}", fg="red", err=True)
        sys.exit(3)

    if as_json:
        click.echo(json.dumps(data, indent=2))
        sys.exit(0)

    mem = data["memory"]
    host_mem = mem["host"]
    conc = data["concurrency"]["global"]
    click.secho(f"LLM Orchestrator (http://{host}:{port}) | uptime={data['uptime_s']}s", bold=True)
    click.echo(
        f"Memory: committed={mem['committed_gb']:.2f}/{mem['ceiling_gb']:.2f} GB "
        f"(headroom={mem['headroom_gb']:.2f} GB, os_reserve={mem['os_reserve_gb']:.1f} GB) | "
        f"macOS pressure={host_mem['pressure_level']} free={host_mem['free_pct']}%"
    )
    click.echo(
        f"Concurrency: active={conc['active']}/{conc['capacity']} "
        f"queued={conc['waiting']}/{conc['max_queue_size']} "
        f"429s={data['concurrency']['rejected_429_total']} "
        f"evictions={data['evictions_total']} 503s={data['eviction_blocked_503_total']}"
    )
    click.echo("")
    click.echo(
        f"{'MODEL':<26} {'BACKEND':<13} {'STATE':<9} {'PORT':<6} {'PID':<7} "
        f"{'EST/RSS GB':<12} {'INFLIGHT':<9} {'IDLE(s)':<8}"
    )
    click.echo("-" * 96)
    for m in data["models"]:
        pid_str = str(m["pid"]) if m["pid"] else "-"
        mem_str = f"{m['estimated_memory_gb']:.1f}/{m['rss_gb']:.2f}"
        click.echo(
            f"{m['id']:<26} {m['backend']:<13} {m['state']:<9} {m['port']:<6} {pid_str:<7} "
            f"{mem_str:<12} {m['in_flight']:<9} {m['idle_s']:<8}"
        )


@main.command()
@click.option("-c", "--config", "config_override", default=None, help="Path to YAML config.")
@click.option("--timeout", default=20.0, show_default=True, help="Seconds to wait before SIGKILL.")
@click.option("--force", is_flag=True, help="Send SIGKILL immediately.")
@click.pass_context
def stop(ctx: click.Context, config_override: str | None, timeout: float, force: bool) -> None:
    """Gracefully stop the running orchestrator and all managed backend processes."""
    config_path = _resolve_config_path(ctx, config_override)
    cfg, _ = load_and_validate_config(config_path, check_environment=False)
    if cfg is None:
        click.secho(f"Could not load config '{config_path}' to locate PID file.", fg="red", err=True)
        sys.exit(1)

    pid_file, runtime_file, _ = _state_paths(cfg.global_config.log_dir)
    pid = _read_pid(pid_file)
    if pid is None:
        click.echo("Orchestrator is not running (no PID file).")
        sys.exit(0)

    if not _pid_alive(pid):
        pid_file.unlink(missing_ok=True)
        runtime_file.unlink(missing_ok=True)
        click.echo(f"Cleaned up stale PID file (PID {pid} was not running).")
        sys.exit(0)

    sig = signal.SIGKILL if force else signal.SIGTERM
    try:
        os.kill(pid, sig)
    except ProcessLookupError:
        pass
    if force:
        _kill_recorded_children(cfg.global_config.log_dir)

    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not _pid_alive(pid):
            pid_file.unlink(missing_ok=True)
            runtime_file.unlink(missing_ok=True)
            click.secho(f"Orchestrator (PID {pid}) stopped cleanly.", fg="green")
            sys.exit(0)
        time.sleep(0.2)

    click.secho(f"Orchestrator (PID {pid}) did not exit in {timeout}s; sending SIGKILL.", fg="yellow")
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    _kill_recorded_children(cfg.global_config.log_dir)
    pid_file.unlink(missing_ok=True)
    runtime_file.unlink(missing_ok=True)
    click.secho("Orchestrator stopped.", fg="green")


if __name__ == "__main__":
    main()
