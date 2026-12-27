type TauriInvoke = <T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

function getTauriInvoke(): TauriInvoke | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    __TAURI__?: { core?: { invoke?: TauriInvoke } };
    __TAURI_INTERNALS__?: { invoke?: TauriInvoke };
  };
  if (typeof w.__TAURI__?.core?.invoke === "function") {
    return w.__TAURI__.core.invoke;
  }
  if (typeof w.__TAURI_INTERNALS__?.invoke === "function") {
    return w.__TAURI_INTERNALS__.invoke;
  }
  return null;
}

export function isNativeDialogAvailable(): boolean {
  return getTauriInvoke() !== null;
}

export async function pickProjectFolder(
  initialPath?: string,
): Promise<string | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  const result = await invoke<string | null>("pick_folder", {
    initialPath: initialPath || null,
  });
  return typeof result === "string" && result.trim().length > 0 ? result : null;
}

export async function ensureDaemonRunning(): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  try {
    return await invoke<boolean>("ensure_daemon");
  } catch {
    return false;
  }
}
