import { execFileSync } from "node:child_process";
import os from "node:os";
import { listModels } from "./models.js";
import type {
  ModelConfig,
  ModelFitTier,
  ModelRecommendation,
  SystemHardwareProfile,
  SystemRecommendationReport,
} from "./protocol.js";

function round1(value: number): number {
  return Number(value.toFixed(1));
}

/**
 * Detects host CPU, RAM, and GPU / Unified Memory budget for local LLM sizing.
 */
export function detectSystemHardware(): SystemHardwareProfile {
  const platform = os.platform();
  const arch = os.arch();
  const cpus = os.cpus();
  const cpuCores = cpus.length || 1;
  let cpuModel = cpus[0]?.model?.trim() || "Unknown CPU";
  const totalMemoryGb = round1(os.totalmem() / 1024 ** 3);
  const freeMemoryGb = round1(os.freemem() / 1024 ** 3);
  const isAppleSilicon = platform === "darwin" && arch === "arm64";

  let gpuName: string | undefined;
  let gpuMemoryGb: number | undefined;
  let usableGpuBudgetGb = round1(totalMemoryGb * 0.5);

  if (platform === "darwin") {
    try {
      const brand = execFileSync("sysctl", ["-n", "machdep.cpu.brand_string"], {
        encoding: "utf8",
        timeout: 600,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (brand) {
        cpuModel = brand;
      }
    } catch {
      // Fall back to os.cpus() model
    }

    if (isAppleSilicon) {
      gpuName = `${cpuModel} Unified GPU`;
      gpuMemoryGb = totalMemoryGb;
      usableGpuBudgetGb = round1(totalMemoryGb * 0.75);
    }
  } else {
    try {
      const out = execFileSync(
        "nvidia-smi",
        ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
        {
          encoding: "utf8",
          timeout: 800,
          stdio: ["ignore", "pipe", "ignore"],
        }
      ).trim();

      const firstLine = out.split(/\r?\n/)[0]?.trim();
      if (firstLine) {
        const parts = firstLine.split(",");
        if (parts.length >= 2) {
          const parsedName = parts[0].trim();
          const memMiB = Number(parts[1].trim());
          if (parsedName && Number.isFinite(memMiB) && memMiB > 0) {
            const vramGb = round1(memMiB / 1024);
            gpuName = parsedName;
            gpuMemoryGb = vramGb;
            usableGpuBudgetGb = round1(vramGb * 0.9);
          }
        }
      }
    } catch {
      // No NVIDIA GPU detected; keep CPU/RAM fallback budget
    }
  }

  return {
    platform,
    arch,
    cpuModel,
    cpuCores,
    totalMemoryGb,
    freeMemoryGb,
    isAppleSilicon,
    gpuName,
    gpuMemoryGb,
    usableGpuBudgetGb,
  };
}

/**
 * Queries local Ollama `/api/tags` to list already-downloaded model names.
 */
export async function listInstalledOllamaModels(
  baseUrl = process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434"
): Promise<string[]> {
  try {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const response = await fetch(`${cleanBase}/api/tags`, {
      method: "GET",
      signal: AbortSignal.timeout(1200),
    });
    if (!response.ok) return [];

    const data = (await response.json()) as {
      models?: Array<{ name?: string; model?: string }>;
    };
    if (!Array.isArray(data.models)) return [];

    const seen = new Set<string>();
    const names: string[] = [];
    for (const entry of data.models) {
      const name = (entry.name || entry.model || "").trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
    return names;
  } catch {
    return [];
  }
}

export function isModelInstalledInOllama(model: ModelConfig, installedOllamaModels: string[]): boolean {
  if (model.provider !== "ollama" || installedOllamaModels.length === 0) return false;
  const target = model.model.toLowerCase();
  const targetNoLatest = target.replace(/:latest$/, "");
  return installedOllamaModels.some((installed) => {
    const norm = installed.toLowerCase();
    const normNoLatest = norm.replace(/:latest$/, "");
    return norm === target || normNoLatest === targetNoLatest;
  });
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

/**
 * Scores and ranks configured models against the detected system hardware profile.
 */
export function recommendModelsForSystem(
  hardware: SystemHardwareProfile,
  models?: ModelConfig[],
  installedOllamaModels: string[] = []
): SystemRecommendationReport {
  const catalog = listModels(models);
  const budget = hardware.usableGpuBudgetGb;

  const recommendations: ModelRecommendation[] = catalog.map((model) => {
    const installed = isModelInstalledInOllama(model, installedOllamaModels);

    if (model.tier === "cloud") {
      const score = budget < 6 ? 88 : 62;
      const reason =
        budget < 6
          ? "Recommended cloud route — local GPU budget is under 6 GB"
          : "Cloud fallback for heavy reasoning or escalation";
      return {
        model,
        fit: "cloud" as ModelFitTier,
        score,
        installed: false,
        reason,
      };
    }

    const est = model.estimatedMemoryGb ?? 8;
    const isMlx = model.id.toLowerCase().includes("mlx") || model.model.toLowerCase().includes("mlx");

    let fit: ModelFitTier;
    let score: number;
    let reason: string;

    if (est <= budget * 0.65) {
      fit = "ideal";
      score = 78 + Math.min(12, Math.round(est * 0.45));
      if (model.tier === "local-heavy") score += 4;
      else if (model.tier === "local-medium") score += 2;
      if (hardware.isAppleSilicon && isMlx) score += 6;
      if (installed) score += 5;
      if (model.provider === "lmstudio" || model.provider === "openai-compat") score -= 4;
      const tags: string[] = [];
      if (hardware.isAppleSilicon && isMlx) tags.push("Apple Silicon MLX");
      if (installed) tags.push("Installed");
      const suffix = tags.length > 0 ? ` · ${tags.join(" · ")}` : "";
      reason = `Ideal fit (~${est} GB / ${budget} GB GPU budget)${suffix}`;
    } else if (est <= budget * 0.9) {
      fit = "good";
      score = 66 + Math.min(8, Math.round(est * 0.3));
      if (hardware.isAppleSilicon && isMlx) score += 5;
      if (installed) score += 5;
      if (model.provider === "lmstudio" || model.provider === "openai-compat") score -= 4;
      const tags: string[] = [];
      if (hardware.isAppleSilicon && isMlx) tags.push("Apple Silicon MLX");
      if (installed) tags.push("Installed");
      const suffix = tags.length > 0 ? ` · ${tags.join(" · ")}` : "";
      reason = `Good fit (~${est} GB / ${budget} GB GPU budget)${suffix}`;
    } else if (est <= budget * 1.15) {
      fit = "tight";
      score = 42 + (installed ? 4 : 0) + (hardware.isAppleSilicon && isMlx ? 3 : 0);
      reason = `Tight fit (~${est} GB vs ${budget} GB budget) — partial CPU offload or tight context`;
    } else {
      fit = "too-large";
      score = 15;
      reason = `Too large for GPU (~${est} GB exceeds ${budget} GB usable budget)`;
    }

    return {
      model,
      fit,
      score: clampScore(score),
      installed,
      reason,
    };
  });

  recommendations.sort((a, b) => b.score - a.score);

  const isComfortablyFitting = (r: ModelRecommendation): boolean =>
    r.fit === "ideal" || r.fit === "good";

  const localFitting = recommendations.filter(
    (r) =>
      r.model.tier !== "cloud" &&
      r.model.tier !== "local-vision" &&
      isComfortablyFitting(r)
  );
  const cloudRec = recommendations.find((r) => r.model.tier === "cloud");

  // Best Primary: highest-scoring local model that fits (ideal/good), or cloud if < 6 GB
  const bestPrimaryRec =
    (budget < 6 ? cloudRec : undefined) ??
    localFitting[0] ??
    cloudRec ??
    recommendations[0];

  // Best Fast: best local-fast that fits
  const bestFastRec =
    recommendations.find((r) => r.model.tier === "local-fast" && isComfortablyFitting(r)) ??
    recommendations.find((r) => r.model.tier === "local-fast" && r.fit === "tight") ??
    bestPrimaryRec;

  // Best Heavy: best local-heavy or local-medium that fits
  const bestHeavyRec =
    recommendations.find(
      (r) =>
        (r.model.tier === "local-heavy" || r.model.tier === "local-medium") &&
        isComfortablyFitting(r)
    ) ??
    recommendations.find(
      (r) =>
        (r.model.tier === "local-heavy" || r.model.tier === "local-medium") &&
        r.fit === "tight"
    ) ??
    cloudRec ??
    bestPrimaryRec;

  // Best Vision: best supportsVision model that fits (prefer local when budget >= 6)
  const bestVisionRec =
    (budget >= 6
      ? recommendations.find(
          (r) =>
            r.model.supportsVision &&
            r.model.tier !== "cloud" &&
            isComfortablyFitting(r)
        )
      : undefined) ??
    recommendations.find((r) => r.model.supportsVision && r.fit === "cloud") ??
    recommendations.find((r) => r.model.supportsVision && r.fit === "tight") ??
    recommendations.find((r) => r.model.supportsVision) ??
    bestPrimaryRec;

  const bestPrimaryId = bestPrimaryRec?.model.id ?? "";
  const bestFastId = bestFastRec?.model.id ?? "";
  const bestHeavyId = bestHeavyRec?.model.id ?? "";
  const bestVisionId = bestVisionRec?.model.id ?? "";

  for (const rec of recommendations) {
    if (rec.model.id === bestPrimaryId) rec.isBestPrimary = true;
    if (rec.model.id === bestFastId) rec.isBestFast = true;
    if (rec.model.id === bestHeavyId) rec.isBestHeavy = true;
    if (rec.model.id === bestVisionId) rec.isBestVision = true;
  }

  const hwLabel = hardware.gpuName
    ? `${hardware.cpuModel} (${hardware.totalMemoryGb} GB RAM · ${hardware.usableGpuBudgetGb} GB GPU budget)`
    : `${hardware.cpuModel} (${hardware.totalMemoryGb} GB RAM · ${hardware.usableGpuBudgetGb} GB usable budget)`;

  const summary = `${hwLabel} — Primary: ${bestPrimaryRec?.model.label ?? "None"} · Fast: ${bestFastRec?.model.label ?? "None"} · Heavy: ${bestHeavyRec?.model.label ?? "None"} · Vision: ${bestVisionRec?.model.label ?? "None"}`;

  return {
    hardware,
    installedOllamaModels,
    recommendations,
    bestPrimaryId,
    bestFastId,
    bestHeavyId,
    bestVisionId,
    summary,
  };
}

/**
 * Detects system hardware, queries installed Ollama models, and returns a full recommendation report.
 */
export async function getSystemRecommendationReport(
  models?: ModelConfig[]
): Promise<SystemRecommendationReport> {
  const hardware = detectSystemHardware();
  const installedOllamaModels = await listInstalledOllamaModels();
  return recommendModelsForSystem(hardware, models, installedOllamaModels);
}
