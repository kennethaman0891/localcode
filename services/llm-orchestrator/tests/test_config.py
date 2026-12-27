"""Tests for declarative YAML config schema, loopback enforcement, and budget validation."""

from __future__ import annotations

from pathlib import Path

import yaml

from orchestrator.config import load_and_validate_config

REPO_ROOT = Path(__file__).resolve().parent.parent
SAMPLE_CONFIG = REPO_ROOT / "config" / "models.yaml"


def _write_yaml(tmp_path: Path, data: dict) -> Path:
    p = tmp_path / "models.yaml"
    p.write_text(yaml.safe_dump(data), encoding="utf-8")
    return p


def _base_config() -> dict:
    return {
        "version": 1,
        "global": {
            "memory_ceiling_gb": 16.5,
            "os_reserve_gb": 7.0,
            "proxy_host": "127.0.0.1",
            "proxy_port": 8400,
        },
        "models": [
            {
                "id": "m1",
                "backend": "vllm_mlx",
                "source": "mlx-community/m1",
                "estimated_memory_gb": 7.0,
                "weight_gb": 5.0,
                "kv_cache_gb": 1.0,
                "overhead_gb": 1.0,
                "ctx_size": 8192,
                "parallel_slots": 2,
                "kv_cache_type": "q8_0",
                "capabilities": ["chat", "coding"],
                "priority": 80,
                "port": 8101,
                "max_concurrent_requests": 2,
            }
        ],
        "routes": [{"match": {"alias": "coding"}, "target_model": "m1"}],
    }


def test_sample_24gb_config_is_valid() -> None:
    cfg, report = load_and_validate_config(SAMPLE_CONFIG, check_environment=False)
    assert cfg is not None
    assert report.ok, f"Unexpected errors: {report.errors}"
    assert cfg.global_config.proxy_host == "127.0.0.1"
    assert cfg.global_config.memory_ceiling_gb == 16.5


def test_rejects_non_loopback_proxy_host_by_default(tmp_path: Path) -> None:
    data = _base_config()
    data["global"]["proxy_host"] = "0.0.0.0"
    cfg, report = load_and_validate_config(_write_yaml(tmp_path, data), check_environment=False)
    assert cfg is None
    assert not report.ok
    assert any("non-loopback" in e for e in report.errors)


def test_allows_non_loopback_with_explicit_opt_in_and_warning(tmp_path: Path) -> None:
    data = _base_config()
    data["global"]["proxy_host"] = "0.0.0.0"
    data["global"]["allow_non_loopback"] = True
    cfg, report = load_and_validate_config(_write_yaml(tmp_path, data), check_environment=False)
    assert cfg is not None
    assert report.ok
    assert any("non-loopback" in w for w in report.warnings)


def test_rejects_port_collision_and_duplicate_ids(tmp_path: Path) -> None:
    data = _base_config()
    m2 = dict(data["models"][0])
    m2["id"] = "m1"  # duplicate id AND port 8101
    data["models"].append(m2)
    cfg, report = load_and_validate_config(_write_yaml(tmp_path, data), check_environment=False)
    assert cfg is not None
    assert not report.ok
    assert any("Duplicate model id" in e for e in report.errors)
    assert any("Port collision" in e for e in report.errors)


def test_rejects_single_model_exceeding_ceiling(tmp_path: Path) -> None:
    data = _base_config()
    data["models"][0]["estimated_memory_gb"] = 18.0
    cfg, report = load_and_validate_config(_write_yaml(tmp_path, data), check_environment=False)
    assert cfg is not None
    assert not report.ok
    assert any("exceeds global.memory_ceiling_gb" in e for e in report.errors)


def test_rejects_dangling_route_and_capability_mismatch(tmp_path: Path) -> None:
    data = _base_config()
    data["routes"] = [
        {"match": {"alias": "ghost"}, "target_model": "missing-model"},
        {"match": {"capability": "embeddings"}, "target_model": "m1"},
    ]
    cfg, report = load_and_validate_config(_write_yaml(tmp_path, data), check_environment=False)
    assert cfg is not None
    assert not report.ok
    assert any("unknown target_model" in e for e in report.errors)
    assert any("does not declare it" in e for e in report.errors)


def test_rejects_llama_server_concurrency_mismatch(tmp_path: Path) -> None:
    data = _base_config()
    data["models"][0]["backend"] = "llama_server"
    data["models"][0]["parallel_slots"] = 2
    data["models"][0]["max_concurrent_requests"] = 4
    cfg, report = load_and_validate_config(_write_yaml(tmp_path, data), check_environment=False)
    assert cfg is None
    assert not report.ok
    assert any("must match parallel_slots" in e for e in report.errors)
