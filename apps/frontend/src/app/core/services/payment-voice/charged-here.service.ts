import { Injectable } from '@angular/core';

const DEVICE_KEY = 'vendix:device-id';
const ORDERS_KEY = 'vendix:charged-here/v1';
const REMEMBER_MS = 24 * 60 * 60_000;
const MAX_ORDERS = 500;
/** Lo máximo que un aviso espera a que termine el cobro que se hace en este equipo. */
const MAX_WAIT_MS = 15_000;

/** Una orden (`900`) o un pago (`order_payment:10`). */
export type ChargedKey = number | string;

/**
 * QUI-1465 — qué equipo es este y qué se cobró desde él en las
 * últimas 24 horas. Vive en `localStorage`: lo comparten sus pestañas y no
 * guarda valores ni nombres.
 */
@Injectable({ providedIn: 'root' })
export class ChargedHereService {
  /** Con el almacenamiento bloqueado, el equipo vale mientras la página esté abierta. */
  private fallbackId: string | null = null;
  private readonly charging = new Set<Promise<void>>();

  deviceId(): string {
    const saved = this.read(DEVICE_KEY);
    if (saved) return saved;
    const id = (this.fallbackId ??= newId());
    this.write(DEVICE_KEY, id);
    return id;
  }

  /** Empieza un cobro; llamar lo que devuelve cuando el servidor responda. */
  begin(): () => void {
    let done!: () => void;
    const charge = new Promise<void>((resolve) => (done = resolve));
    this.charging.add(charge);
    return () => {
      this.charging.delete(charge);
      done();
    };
  }

  /**
   * El aviso del pago puede llegar antes que la respuesta del cobro, cuando aún no
   * se sabe que fue aquí. `null` si no hay ningún cobro en curso.
   */
  settled(): Promise<void> | null {
    if (!this.charging.size) return null;
    let timer: ReturnType<typeof setTimeout>;
    const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, MAX_WAIT_MS)));
    return Promise.race([Promise.all(this.charging).then(() => undefined), limit]).finally(() => clearTimeout(timer));
  }

  remember(key: ChargedKey, now = Date.now()): void {
    const orders = this.orders(now).filter(([saved]) => saved !== key);
    orders.push([key, now]);
    this.write(ORDERS_KEY, JSON.stringify(orders.slice(-MAX_ORDERS)));
  }

  wasChargedHere(key: ChargedKey | null, now = Date.now()): boolean {
    return key !== null && this.orders(now).some(([saved]) => saved === key);
  }

  private orders(now: number): Array<[ChargedKey, number]> {
    try {
      const saved: unknown = JSON.parse(this.read(ORDERS_KEY) ?? '[]');
      if (!Array.isArray(saved)) return [];
      return saved.filter((entry) => Array.isArray(entry) && now - Number(entry[1]) < REMEMBER_MS);
    } catch {
      return [];
    }
  }

  private read(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  private write(key: string, value: string): void {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Almacenamiento lleno o bloqueado: el pago suena en la caja abierta.
    }
  }
}

/** `randomUUID` solo existe en páginas seguras. */
function newId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}
