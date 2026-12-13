const STORAGE_KEY = "device-name";

export function deviceName(): string | null {
  try {
    const value = localStorage.getItem(STORAGE_KEY)?.trim();
    if (!value) return null;
    return Array.from(value).slice(0, 40).join("");
  } catch {
    return null;
  }
}

export function rememberDeviceName(value: string): void {
  const cleaned = Array.from(value.trim()).slice(0, 40).join("");
  try {
    if (cleaned) localStorage.setItem(STORAGE_KEY, cleaned);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Device names are optional when storage is unavailable.
  }
}
