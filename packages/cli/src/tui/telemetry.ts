import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import type { SystemVitals } from "./types.js";

export type { SystemVitals } from "./types.js";

export const HIGH_USAGE_THRESHOLD = 90;

const MAX_HISTORY_SAMPLES = 12;
const SPARKLINE_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;

export function getHighUsageWarnings(vitals: SystemVitals): string[] {
  const warnings: string[] = [];
  const cpuPct = Math.round(vitals.cpuUsagePct);
  if (cpuPct >= HIGH_USAGE_THRESHOLD) {
    warnings.push(`CPU ${cpuPct}%`);
  }
  if (vitals.gpuUsagePct !== null) {
    const gpuPct = Math.round(vitals.gpuUsagePct);
    if (gpuPct >= HIGH_USAGE_THRESHOLD) {
      warnings.push(`GPU ${gpuPct}%`);
    }
  }
  return warnings;
}

export function hasHighUsageWarning(vitals: SystemVitals): boolean {
  return getHighUsageWarnings(vitals).length > 0;
}

export function computeCpuUsagePct(prev: os.CpuInfo[], curr: os.CpuInfo[]): number {
  const count = Math.min(prev.length, curr.length);
  if (count === 0) return 0;

  let idleDelta = 0;
  let totalDelta = 0;
  for (let i = 0; i < count; i++) {
    const p = prev[i]!.times;
    const c = curr[i]!.times;
    const pTotal = p.user + p.nice + p.sys + p.idle + p.irq;
    const cTotal = c.user + c.nice + c.sys + c.idle + c.irq;
    const dTotal = cTotal - pTotal;
    const dIdle = c.idle - p.idle;
    if (dTotal > 0) {
      totalDelta += dTotal;
      idleDelta += Math.max(0, dIdle);
    }
  }

  if (totalDelta <= 0) return 0;
  const pct = ((totalDelta - idleDelta) / totalDelta) * 100;
  return Math.round(Math.min(100, Math.max(0, pct)));
}

export function classifyThermalState(
  tempC: number | null
): "Nominal" | "Warm" | "Hot" | "Critical" | undefined {
  if (tempC === null || !Number.isFinite(tempC)) return undefined;
  if (tempC < 60) return "Nominal";
  if (tempC < 75) return "Warm";
  if (tempC < 88) return "Hot";
  return "Critical";
}

export function renderSparkline(values: number[], width: number): string {
  if (width <= 0) return "";
  const slice = values.slice(-width);
  const chars = slice.map((val) => {
    const clamped = Number.isFinite(val) ? Math.min(100, Math.max(0, val)) : 0;
    const idx = Math.min(
      SPARKLINE_BLOCKS.length - 1,
      Math.max(0, Math.round((clamped / 100) * (SPARKLINE_BLOCKS.length - 1)))
    );
    return SPARKLINE_BLOCKS[idx]!;
  });
  const pad = Math.max(0, width - chars.length);
  return `${SPARKLINE_BLOCKS[0].repeat(pad)}${chars.join("")}`;
}

export function parseIoregGpuUtilization(output: string): number | null {
  if (!output) return null;
  const patterns = [
    /"Device Utilization %"\s*=\s*(\d+)/,
    /"Renderer Utilization %"\s*=\s*(\d+)/,
    /"Tiler Utilization %"\s*=\s*(\d+)/,
  ];
  for (const re of patterns) {
    const match = output.match(re);
    if (match?.[1]) {
      const val = Number.parseInt(match[1], 10);
      if (Number.isFinite(val)) {
        return Math.min(100, Math.max(0, val));
      }
    }
  }
  return null;
}

export function parseNvidiaSmiOutput(output: string): {
  gpuUsagePct: number | null;
  temperatureC: number | null;
} {
  if (!output) return { gpuUsagePct: null, temperatureC: null };
  const firstLine = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return { gpuUsagePct: null, temperatureC: null };

  const parts = firstLine.split(",").map((p) => p.trim());
  const rawGpu = parts[0] ? Number.parseFloat(parts[0]) : Number.NaN;
  const rawTemp = parts[1] ? Number.parseFloat(parts[1]) : Number.NaN;

  const gpuUsagePct = Number.isFinite(rawGpu)
    ? Math.round(Math.min(100, Math.max(0, rawGpu)))
    : null;
  const temperatureC =
    Number.isFinite(rawTemp) && rawTemp > -20 && rawTemp < 150
      ? Math.round(rawTemp * 10) / 10
      : null;

  return { gpuUsagePct, temperatureC };
}

export function parseMacBatteryTemp(output: string): number | null {
  if (!output) return null;
  const match = output.match(/(?:^|[\s{,])"Temperature"\s*=\s*(\d+)/m);
  if (!match?.[1]) return null;
  const raw = Number.parseInt(match[1], 10);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const tempC = raw > 200 ? raw / 100 : raw;
  if (tempC <= 0 || tempC >= 130) return null;
  return Math.round(tempC * 10) / 10;
}

export function parseLinuxThermalTemp(raw: string): number | null {
  if (!raw) return null;
  const parsed = Number.parseFloat(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  const tempC = parsed > 200 ? parsed / 1000 : parsed;
  if (tempC <= 0 || tempC >= 150) return null;
  return Math.round(tempC * 10) / 10;
}

function parsePlainCelsiusOutput(output: string): number | null {
  if (!output) return null;
  const match = output.match(/(-?\d+(?:\.\d+)?)/);
  if (!match?.[1]) return null;
  const val = Number.parseFloat(match[1]);
  if (!Number.isFinite(val) || val <= 0 || val >= 150) return null;
  return Math.round(val * 10) / 10;
}

function execFileSafe(cmd: string, args: string[], timeoutMs = 800): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        cmd,
        args,
        { timeout: timeoutMs, maxBuffer: 256 * 1024, encoding: "utf8" },
        (err, stdout) => {
          if (err || typeof stdout !== "string") {
            resolve(null);
            return;
          }
          resolve(stdout);
        }
      );
    } catch {
      resolve(null);
    }
  });
}

async function readLinuxThermalZoneTemp(): Promise<number | null> {
  for (let i = 0; i < 4; i++) {
    try {
      const raw = await fs.promises.readFile(
        `/sys/class/thermal/thermal_zone${i}/temp`,
        "utf8"
      );
      const parsed = parseLinuxThermalTemp(raw);
      if (parsed !== null) return parsed;
    } catch {
      // Try next zone
    }
  }
  return null;
}

async function probeDarwinGpuAndTemp(): Promise<{
  gpuUsagePct: number | null;
  temperatureC: number | null;
}> {
  const [ioregGpuOut, osxTempOut] = await Promise.all([
    execFileSafe("ioreg", ["-r", "-d", "1", "-c", "IOAccelerator"]),
    execFileSafe("osx-cpu-temp", []),
  ]);

  const gpuUsagePct = ioregGpuOut ? parseIoregGpuUtilization(ioregGpuOut) : null;
  let temperatureC = osxTempOut ? parsePlainCelsiusOutput(osxTempOut) : null;

  if (temperatureC === null) {
    const smcOut = await execFileSafe("smctemp", ["-c"]);
    if (smcOut) {
      temperatureC = parsePlainCelsiusOutput(smcOut);
    }
  }

  if (temperatureC === null) {
    const battOut = await execFileSafe("ioreg", ["-r", "-n", "AppleSmartBattery"]);
    if (battOut) {
      temperatureC = parseMacBatteryTemp(battOut);
    }
  }

  return { gpuUsagePct, temperatureC };
}

async function probeNvidiaAndLinuxTemp(platform: NodeJS.Platform): Promise<{
  gpuUsagePct: number | null;
  temperatureC: number | null;
}> {
  const nvidiaOut = await execFileSafe("nvidia-smi", [
    "--query-gpu=utilization.gpu,temperature.gpu",
    "--format=csv,noheader,nounits",
  ]);
  const parsed = nvidiaOut
    ? parseNvidiaSmiOutput(nvidiaOut)
    : { gpuUsagePct: null, temperatureC: null };

  let temperatureC = parsed.temperatureC;
  if (temperatureC === null && platform === "linux") {
    temperatureC = await readLinuxThermalZoneTemp();
  }

  return { gpuUsagePct: parsed.gpuUsagePct, temperatureC };
}

export function createSystemVitalsSampler(): { sample(): Promise<SystemVitals> } {
  let prevCpus: os.CpuInfo[] | null = null;
  const cpuHistory: number[] = [];
  const gpuHistory: number[] = [];

  return {
    async sample(): Promise<SystemVitals> {
      const currCpus = os.cpus();
      let cpuUsagePct: number;
      if (prevCpus && prevCpus.length > 0) {
        cpuUsagePct = computeCpuUsagePct(prevCpus, currCpus);
      } else {
        const load1m = os.loadavg()[0] ?? 0;
        const cores = Math.max(1, currCpus.length);
        cpuUsagePct = Math.round(Math.min(100, Math.max(0, (load1m / cores) * 100)));
      }
      prevCpus = currCpus;

      const platform = process.platform;
      let gpuUsagePct: number | null = null;
      let temperatureC: number | null = null;

      try {
        if (platform === "darwin") {
          const res = await probeDarwinGpuAndTemp();
          gpuUsagePct = res.gpuUsagePct;
          temperatureC = res.temperatureC;
        } else if (platform === "linux" || platform === "win32") {
          const res = await probeNvidiaAndLinuxTemp(platform);
          gpuUsagePct = res.gpuUsagePct;
          temperatureC = res.temperatureC;
        }
      } catch {
        // Ignore probe failures cleanly
      }

      cpuHistory.push(cpuUsagePct);
      if (cpuHistory.length > MAX_HISTORY_SAMPLES) {
        cpuHistory.splice(0, cpuHistory.length - MAX_HISTORY_SAMPLES);
      }

      if (gpuUsagePct !== null) {
        gpuHistory.push(gpuUsagePct);
        if (gpuHistory.length > MAX_HISTORY_SAMPLES) {
          gpuHistory.splice(0, gpuHistory.length - MAX_HISTORY_SAMPLES);
        }
      }

      return {
        cpuUsagePct,
        gpuUsagePct,
        temperatureC,
        thermalState: classifyThermalState(temperatureC),
        cpuHistory: [...cpuHistory],
        gpuHistory: [...gpuHistory],
        sampledAt: Date.now(),
      };
    },
  };
}
