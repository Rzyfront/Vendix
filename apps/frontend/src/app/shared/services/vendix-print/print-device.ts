/** Lo que Vendix guarda en este navegador para imprimir. Nada de esto es de la cuenta. */
const DEVICE_KEY = 'vendix.kitchen-print-device';
const PREFERENCE_KEY = 'vendix.print-destination';

/**
 * Dónde imprime este dispositivo: en el equipo que diga la tienda (de fábrica), aquí
 * mismo con la ventana del navegador, o según se elija cada vez.
 */
export type PrintDestinationPreference = 'point' | 'here' | 'ask';
const PREFERENCES: readonly string[] = ['point', 'here', 'ask'] satisfies PrintDestinationPreference[];

/** La clave de este navegador, solo si ya la tiene. */
export function savedPrintDeviceKey(): string | null {
  try {
    return localStorage.getItem(DEVICE_KEY);
  } catch {
    return null;
  }
}

/** La clave de este navegador. Sin almacenamiento no puede ser un equipo que imprime. */
export function printDeviceKey(): string | null {
  const saved = savedPrintDeviceKey();
  if (saved) return saved;
  try {
    const key = crypto.randomUUID();
    localStorage.setItem(DEVICE_KEY, key);
    return key;
  } catch {
    return null;
  }
}

export function printDestinationPreference(): PrintDestinationPreference {
  try {
    const saved = localStorage.getItem(PREFERENCE_KEY);
    return saved && PREFERENCES.includes(saved) ? (saved as PrintDestinationPreference) : 'point';
  } catch {
    return 'point';
  }
}

/** `false` si este navegador no guarda datos. */
export function savePrintDestinationPreference(value: PrintDestinationPreference): boolean {
  try {
    localStorage.setItem(PREFERENCE_KEY, value);
    return true;
  } catch {
    return false;
  }
}

/** Nombre legible del equipo para la lista: «Chrome en Windows». */
export function printDeviceName(): string {
  const agent = navigator.userAgent;
  const browser = /Edg\//.test(agent) ? 'Edge' : /Firefox\//.test(agent) ? 'Firefox' : /Chrome\//.test(agent) ? 'Chrome' : 'Safari';
  const system = /Windows/.test(agent) ? 'Windows' : /Android/.test(agent) ? 'Android' : /iPhone|iPad/.test(agent) ? 'iPhone o iPad' : /Mac/.test(agent) ? 'Mac' : 'este equipo';
  return `${browser} en ${system}`;
}
