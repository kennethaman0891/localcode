"""Declarative YAML configuration schema and validator for the LLM orchestrator."""

from __future__ import annotations

import ipaddress
import os
import shlex
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

Capability = Literal[
    "chat",
    "coding",
    "embeddings",
    "vision",
    "tool_calling",
    "reasoning",
    "anthropic_messages",
]
BackendType = Literal["vllm_mlx", "llama_server"]
KvCacheType = Literal["f16", "bf16", "q8_0", "q4_0", "q4_1", "iq4_nl", "auto"]


def is_loopback_host(host: str) -> bool:
    """Return True if host is localhost or a loopback IP address."""
    if host.strip().lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host.strip()).is_loopback
    except ValueError:
        return False


class GlobalConfig(BaseModel):
    """Global orchestrator memory, networking, lifecycle, and concurrency settings."""

    model_config = ConfigDict(extra="forbid")

    memory_ceiling_gb: float = Field(default=16.5, gt=0.5, le=192.0)
    os_reserve_gb: float = Field(default=7.0, ge=2.0, le=64.0)
    health_poll_interval_s: float = Field(default=5.0, ge=0.2, le=60.0)
    idle_unload_s: int = Field(default=600, ge=0)
    log_dir: Path = Field(default=Path("~/.local/state/llm-orchestrator"), validate_default=True)

    proxy_host: str = Field(default="127.0.0.1")
    allow_non_loopback: bool = Field(default=False)
    proxy_port: int = Field(default=8400, ge=1024, le=65535)

    global_max_concurrent_requests: int = Field(default=2, ge=1, le=256)
    max_queue_size: int = Field(default=16, ge=0, le=1024)
    queue_timeout_s: float = Field(default=30.0, gt=0.0, le=600.0)
    load_timeout_s: float = Field(default=120.0, gt=0.5, le=900.0)
    evict_timeout_s: float = Field(default=15.0, gt=0.2, le=120.0)
    startup_poll_interval_s: float = Field(default=0.25, ge=0.05, le=5.0)
    min_residency_s: float = Field(default=5.0, ge=0.0, le=300.0)
    backoff_base_s: float = Field(default=2.0, ge=0.1, le=60.0)
    backoff_max_s: float = Field(default=60.0, ge=0.5, le=600.0)

    @field_validator("log_dir", mode="after")
    @classmethod
    def _expand_log_dir(cls, value: Path) -> Path:
        return value.expanduser()

    @model_validator(mode="after")
    def _validate_bind_host(self) -> "GlobalConfig":
        if not is_loopback_host(self.proxy_host) and not self.allow_non_loopback:
            raise ValueError(
                f"proxy_host='{self.proxy_host}' is non-loopback. "
                "Bind to 127.0.0.1 or explicitly set allow_non_loopback: true."
            )
        return self


class BackendBinaryConfig(BaseModel):
    """Configuration for a managed inference server binary."""

    model_config = ConfigDict(extra="forbid")

    executable: str = Field(min_length=1)
    default_host: str = Field(default="127.0.0.1")
    default_port: int = Field(ge=1024, le=65535)
    default_args: list[str] = Field(default_factory=list)
    env: dict[str, str] = Field(default_factory=dict)
    health_path: str = Field(default="/health")

    @field_validator("default_host")
    @classmethod
    def _must_be_loopback(cls, value: str) -> str:
        if not is_loopback_host(value):
            raise ValueError(
                f"Backend default_host='{value}' must be a loopback address (127.0.0.1/localhost)."
            )
        return value


class BackendsConfig(BaseModel):
    """Backend definitions for vllm-mlx and llama-server."""

    model_config = ConfigDict(extra="forbid")

    vllm_mlx: BackendBinaryConfig = Field(
        default_factory=lambda: BackendBinaryConfig(
            executable="vllm-mlx",
            default_host="127.0.0.1",
            default_port=8000,
            default_args=["--continuous-batching", "--enable-metrics"],
            health_path="/health",
        )
    )
    llama_server: BackendBinaryConfig = Field(
        default_factory=lambda: BackendBinaryConfig(
            executable="llama-server",
            default_host="127.0.0.1",
            default_port=9931,
            default_args=[
                "--slots",
                "--metrics",
                "--flash-attn",
                "on",
                "--jinja",
                "--cont-batching",
            ],
            health_path="/health",
        )
    )


class ModelProfile(BaseModel):
    """Declarative model profile managed by the supervisor."""

    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=128, pattern=r"^[a-zA-Z0-9._:/-]+$")
    backend: BackendType
    source: str = Field(min_length=1)

    estimated_memory_gb: float = Field(gt=0.05, le=192.0)
    weight_gb: float | None = Field(default=None, gt=0.0)
    kv_cache_gb: float | None = Field(default=None, ge=0.0)
    overhead_gb: float | None = Field(default=None, ge=0.0)

    ctx_size: int = Field(default=8192, ge=256, le=262144)
    parallel_slots: int = Field(default=2, ge=1, le=32)
    kv_cache_type: KvCacheType = Field(default="q8_0")
    capabilities: list[Capability] = Field(min_length=1)
    priority: int = Field(default=50, ge=0, le=100)
    keep_alive_s: int | None = Field(default=None, ge=0)
    port: int = Field(ge=1024, le=65535)
    max_concurrent_requests: int | None = Field(default=None, ge=1, le=64)
    pinned: bool = Field(default=False)
    extra_args: list[str] = Field(default_factory=list)
    env: dict[str, str] = Field(default_factory=dict)

    @property
    def effective_max_concurrent(self) -> int:
        if self.backend == "llama_server":
            return self.parallel_slots
        return self.max_concurrent_requests or self.parallel_slots

    @model_validator(mode="after")
    def _validate_profile(self) -> "ModelProfile":
        parts = [x for x in (self.weight_gb, self.kv_cache_gb, self.overhead_gb) if x is not None]
        if parts:
            component_sum = sum(parts)
            if self.weight_gb is not None and self.estimated_memory_gb < self.weight_gb:
                raise ValueError(
                    f"Model '{self.id}': estimated_memory_gb ({self.estimated_memory_gb}) "
                    f"cannot be less than weight_gb ({self.weight_gb})."
                )
            if self.estimated_memory_gb < component_sum * 0.95:
                raise ValueError(
                    f"Model '{self.id}': estimated_memory_gb ({self.estimated_memory_gb}) "
                    f"is below sum of breakdown fields ({component_sum:.2f} GB)."
                )
        if (
            self.backend == "llama_server"
            and self.max_concurrent_requests is not None
            and self.max_concurrent_requests != self.parallel_slots
        ):
            raise ValueError(
                f"Model '{self.id}': for llama_server, max_concurrent_requests "
                f"({self.max_concurrent_requests}) must match parallel_slots ({self.parallel_slots})."
            )
        return self


class RouteMatch(BaseModel):
    """Matching criteria for a declarative routing rule."""

    model_config = ConfigDict(extra="forbid")

    alias: str | None = None
    capability: Capability | None = None
    header: dict[str, str] | None = None

    @model_validator(mode="after")
    def _at_least_one_matcher(self) -> "RouteMatch":
        if not (self.alias or self.capability or self.header):
            raise ValueError("RouteMatch must specify at least one of: alias, capability, header.")
        return self


class RouteRule(BaseModel):
    """Maps aliases, capabilities, or headers to target/fallback model profiles."""

    model_config = ConfigDict(extra="forbid")

    match: RouteMatch
    target_model: str = Field(min_length=1)
    fallback_models: list[str] = Field(default_factory=list)


class OrchestratorConfig(BaseModel):
    """Top-level orchestrator configuration."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    version: Literal[1] = 1
    global_config: GlobalConfig = Field(alias="global", default_factory=GlobalConfig)
    backends: BackendsConfig = Field(default_factory=BackendsConfig)
    models: list[ModelProfile] = Field(min_length=1)
    routes: list[RouteRule] = Field(default_factory=list)

    def get_model(self, model_id: str) -> ModelProfile | None:
        for model in self.models:
            if model.id == model_id:
                return model
        return None

    def get_backend_config(self, backend: BackendType) -> BackendBinaryConfig:
        return getattr(self.backends, backend)


@dataclass
class ValidationReport:
    """Result of validating an orchestrator YAML config."""

    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return len(self.errors) == 0

    def to_dict(self) -> dict[str, object]:
        return {
            "ok": self.ok,
            "errors": list(self.errors),
            "warnings": list(self.warnings),
        }


def _get_host_total_memory_gb() -> float | None:
    """Query macOS physical memory via sysctl (fallback to psutil)."""
    try:
        out = subprocess.check_output(
            ["sysctl", "-n", "hw.memsize"],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=2.0,
        ).strip()
        return int(out) / (1024**3)
    except Exception:
        try:
            import psutil

            return psutil.virtual_memory().total / (1024**3)
        except Exception:
            return None


def _executable_exists(executable: str) -> bool:
    try:
        tokens = shlex.split(executable)
    except ValueError:
        return False
    if not tokens:
        return False
    expanded = os.path.expanduser(tokens[0])
    if os.path.sep in expanded:
        return os.path.isfile(expanded) and os.access(expanded, os.X_OK)
    return shutil.which(expanded) is not None


def validate_config(
    config: OrchestratorConfig,
    *,
    check_environment: bool = True,
) -> ValidationReport:
    """Run cross-field, memory-budget, and optional host environment checks."""
    report = ValidationReport()
    g = config.global_config

    # 1. Non-loopback override warning
    if not is_loopback_host(g.proxy_host) and g.allow_non_loopback:
        report.warnings.append(
            f"proxy_host='{g.proxy_host}' is non-loopback (allow_non_loopback=true). "
            "Ensure local firewall protects this port."
        )

    # 2. Model IDs & ports uniqueness
    seen_ids: set[str] = set()
    used_ports: dict[int, str] = {g.proxy_port: "global.proxy_port"}
    models_by_id: dict[str, ModelProfile] = {}

    for m in config.models:
        if m.id in seen_ids:
            report.errors.append(f"Duplicate model id: '{m.id}'.")
        else:
            seen_ids.add(m.id)
            models_by_id[m.id] = m

        if m.port in used_ports:
            report.errors.append(
                f"Port collision on {m.port}: used by both '{used_ports[m.port]}' and model '{m.id}'."
            )
        else:
            used_ports[m.port] = f"model:{m.id}"

        # 3. Single model exceeds ceiling
        if m.estimated_memory_gb > g.memory_ceiling_gb:
            report.errors.append(
                f"Model '{m.id}' estimated_memory_gb ({m.estimated_memory_gb:.2f} GB) "
                f"exceeds global.memory_ceiling_gb ({g.memory_ceiling_gb:.2f} GB)."
            )

        # 4. Breakdown over-reservation drift warning
        parts = [x for x in (m.weight_gb, m.kv_cache_gb, m.overhead_gb) if x is not None]
        if parts and m.estimated_memory_gb > sum(parts) * 1.25:
            report.warnings.append(
                f"Model '{m.id}' estimated_memory_gb ({m.estimated_memory_gb:.2f} GB) is >25% "
                f"above component sum ({sum(parts):.2f} GB); may cause unnecessary evictions."
            )

        # 5. High KV cache pressure warning on 24 GB unified memory
        if m.kv_cache_type == "f16" and m.ctx_size >= 32768:
            report.warnings.append(
                f"Model '{m.id}' uses f16 KV cache at ctx_size={m.ctx_size}; "
                "consider q8_0 or q4_0 on 24 GB unified memory."
            )

        # 6. Local weight file check
        if check_environment:
            is_local_path = (
                m.source.startswith(("/", "~/", "./", "../")) or m.source.endswith(".gguf")
            )
            if is_local_path and not Path(m.source).expanduser().exists():
                report.warnings.append(
                    f"Model '{m.id}' local source path does not exist: '{m.source}'."
                )

    # 7. Pinned models memory sum check
    pinned_sum = sum(m.estimated_memory_gb for m in config.models if m.pinned)
    if pinned_sum > g.memory_ceiling_gb:
        report.errors.append(
            f"Pinned models total ({pinned_sum:.2f} GB) exceeds memory_ceiling_gb ({g.memory_ceiling_gb:.2f} GB)."
        )
    elif pinned_sum > 0:
        non_pinned = [m.estimated_memory_gb for m in config.models if not m.pinned]
        if non_pinned and pinned_sum + max(non_pinned) > g.memory_ceiling_gb:
            report.warnings.append(
                f"Largest on-demand model ({max(non_pinned):.2f} GB) cannot co-reside with "
                f"pinned models ({pinned_sum:.2f} GB) under {g.memory_ceiling_gb:.2f} GB ceiling."
            )

    # 8. Route references & capability checks
    for idx, rule in enumerate(config.routes):
        if rule.match.alias and rule.match.alias in models_by_id:
            report.warnings.append(
                f"Route #{idx + 1} alias '{rule.match.alias}' shadows existing model id "
                f"'{rule.match.alias}' (exact model IDs take precedence over aliases)."
            )

        if rule.target_model not in models_by_id:
            report.errors.append(
                f"Route #{idx + 1} references unknown target_model '{rule.target_model}'."
            )
        else:
            target = models_by_id[rule.target_model]
            if rule.match.capability and rule.match.capability not in target.capabilities:
                report.errors.append(
                    f"Route #{idx + 1} matches capability '{rule.match.capability}', "
                    f"but target_model '{target.id}' does not declare it."
                )

        if rule.target_model in rule.fallback_models:
            report.errors.append(
                f"Route #{idx + 1} duplicates target_model '{rule.target_model}' in fallback_models."
            )
        for fb in rule.fallback_models:
            if fb not in models_by_id:
                report.errors.append(
                    f"Route #{idx + 1} references unknown fallback model '{fb}'."
                )
            elif rule.match.capability and rule.match.capability not in models_by_id[fb].capabilities:
                report.errors.append(
                    f"Route #{idx + 1} matches capability '{rule.match.capability}', "
                    f"but fallback model '{fb}' does not declare it."
                )

    # 9. Host RAM & executable checks
    if check_environment:
        host_ram_gb = _get_host_total_memory_gb()
        if host_ram_gb is not None and (g.memory_ceiling_gb + g.os_reserve_gb) > host_ram_gb + 0.25:
            report.warnings.append(
                f"memory_ceiling_gb ({g.memory_ceiling_gb:.2f}) + os_reserve_gb ({g.os_reserve_gb:.2f}) "
                f"= {g.memory_ceiling_gb + g.os_reserve_gb:.2f} GB exceeds detected host RAM ({host_ram_gb:.2f} GB)."
            )

        referenced_backends = {m.backend for m in config.models}
        for backend_name in sorted(referenced_backends):
            bcfg = config.get_backend_config(backend_name)  # type: ignore[arg-type]
            if not _executable_exists(bcfg.executable):
                report.warnings.append(
                    f"Backend '{backend_name}' executable '{bcfg.executable}' not found in PATH."
                )

    return report


def load_and_validate_config(
    path: str | Path,
    *,
    check_environment: bool = True,
) -> tuple[OrchestratorConfig | None, ValidationReport]:
    """Load YAML from disk, validate with Pydantic, and run cross-field checks."""
    config_path = Path(path).expanduser()
    report = ValidationReport()

    if not config_path.exists():
        report.errors.append(f"Config file not found: {config_path}")
        return None, report

    try:
        raw_text = config_path.read_text(encoding="utf-8")
        raw_data = yaml.safe_load(raw_text)
    except Exception as exc:
        report.errors.append(f"Failed to parse YAML '{config_path}': {exc}")
        return None, report

    if not isinstance(raw_data, dict):
        report.errors.append(f"Config root must be a YAML mapping: {config_path}")
        return None, report

    try:
        cfg = OrchestratorConfig.model_validate(raw_data)
    except ValidationError as exc:
        for err in exc.errors():
            loc = ".".join(str(part) for part in err["loc"])
            report.errors.append(f"{loc}: {err['msg']}")
        return None, report

    cross_report = validate_config(cfg, check_environment=check_environment)
    return cfg, cross_report
