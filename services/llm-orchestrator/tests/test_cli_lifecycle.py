"""Tests for orchestrator CLI: validate, start --daemon, status, and stop."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import yaml

from tests.conftest import MOCK_BACKEND_SCRIPT, get_free_ports


def _run_cli(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "orchestrator.cli", *args],
        capture_output=True,
        text=True,
        timeout=20,
    )


def test_cli_validate_start_status_stop_lifecycle(tmp_path: Path) -> None:
    proxy_port, model_port = get_free_ports(2)
    cfg_path = tmp_path / "models.yaml"
    state_dir = tmp_path / "state"
    mock_cmd = f"{sys.executable} {MOCK_BACKEND_SCRIPT}"

    cfg_data = {
        "version": 1,
        "global": {
            "memory_ceiling_gb": 16.5,
            "os_reserve_gb": 7.0,
            "log_dir": str(state_dir),
            "proxy_host": "127.0.0.1",
            "proxy_port": proxy_port,
        },
        "backends": {
            "vllm_mlx": {
                "executable": mock_cmd,
                "default_host": "127.0.0.1",
                "default_port": 8000,
                "health_path": "/health",
            }
        },
        "models": [
            {
                "id": "cli-test-model",
                "backend": "vllm_mlx",
                "source": "mock/cli",
                "estimated_memory_gb": 4.0,
                "capabilities": ["chat"],
                "port": model_port,
            }
        ],
    }
    cfg_path.write_text(yaml.safe_dump(cfg_data), encoding="utf-8")

    # 1. Validate
    res_val = _run_cli("-c", str(cfg_path), "validate")
    assert res_val.returncode == 0, res_val.stdout + res_val.stderr

    # 2. Start daemon
    res_start = _run_cli("-c", str(cfg_path), "start", "--daemon")
    assert res_start.returncode == 0, res_start.stdout + res_start.stderr
    assert (state_dir / "orchestrator.pid").exists()
    assert (state_dir / "runtime.json").exists()

    try:
        # 3. Duplicate start must fail cleanly
        res_dup = _run_cli("-c", str(cfg_path), "start", "--daemon")
        assert res_dup.returncode == 1

        # 4. Status
        res_status = _run_cli("-c", str(cfg_path), "status")
        assert res_status.returncode == 0, res_status.stdout + res_status.stderr
        assert "cli-test-model" in res_status.stdout
    finally:
        # 5. Stop
        res_stop = _run_cli("-c", str(cfg_path), "stop")
        assert res_stop.returncode == 0, res_stop.stdout + res_stop.stderr
        assert not (state_dir / "orchestrator.pid").exists()
