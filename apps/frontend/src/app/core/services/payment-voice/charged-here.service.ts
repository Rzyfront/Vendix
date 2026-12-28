import { Injectable } from '@angular/core';

const DEVICE_KEY = 'vendix:device-id';
const ORDERS_KEY = 'vendix:charged-here/v1';
const REMEMBER_MS = 24 * 60 * 60_000;
const MAX_ORDERS = 500;

/**
 * QUI-1465 — qué equipo es este y qué órdenes se cobraron desde él en las
 * últimas 24 horas. Vive en `localStorage`: lo comparten sus pestañas y no
 * guarda valores ni nombres.
 */
@Injectable({ providedIn: 'root' })
export class ChargedHereService {
  /** Con el almacenamiento bloqueado, el equipo vale mientras la página esté abierta. */
  private fallbackId: string | null = null;

  deviceId(): string {
    const saved = this.read(DEVICE_KEY);
    if (saved) return saved;
    const id = (this.fallbackId ??= newId());
    this.write(DEVICE_KEY, id);
    return id;
  }

  remember(orderId: number, now = Date.now()): void {
    const orders = this.orders(now).filter(([id]) => id !== orderId);
    orders.push([orderId, now]);
    this.write(ORDERS_KEY, JSON.stringify(orders.slice(-MAX_ORDERS)));
  }

  wasChargedHere(orderId: number | null, now = Date.now()): boolean {
    return orderId !== null && this.orders(now).some(([id]) => id === orderId);
  }

  private orders(now: number): Array<[number, number]> {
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
