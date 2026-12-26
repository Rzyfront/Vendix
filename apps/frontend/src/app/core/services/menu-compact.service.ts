import { Injectable, inject, linkedSignal } from '@angular/core';

import { AuthFacade } from '../store/auth/auth.facade';

const STORAGE_PREFIX = 'vendix:menu-compact';

/**
 * QUI-1395 · Menú lateral amplio o compacto. Depende de la pantalla, así que se
 * guarda en este equipo y por persona: quien comparte el equipo no lo cambia.
 */
@Injectable({ providedIn: 'root' })
export class MenuCompactService {
  private readonly userId = inject(AuthFacade).userId;

  /** Lo elegido en este equipo. De fábrica, amplio. */
  private readonly saved = linkedSignal(() => this.read(this.userId()));
  readonly compact = this.saved.asReadonly();

  /** Cómo está el menú ahora: un grupo lo abre sin cambiar lo elegido. */
  private readonly current = linkedSignal(() => this.saved());
  readonly collapsed = this.current.asReadonly();

  choose(compact: boolean): void {
    this.saved.set(compact);
    this.current.set(compact);
    const userId = this.userId();
    if (userId === null || userId === undefined) return;
    try {
      const key = `${STORAGE_PREFIX}:${userId}`;
      if (compact) localStorage.setItem(key, '1');
      else localStorage.removeItem(key);
    } catch {
      // Sin almacenamiento: vale mientras la página siga abierta.
    }
  }

  toggle(): void {
    this.choose(!this.current());
  }

  expandForNow(): void {
    this.current.set(false);
  }

  /** Vuelve a lo elegido después de `expandForNow()`. */
  restore(): void {
    this.current.set(this.saved());
  }

  private read(userId: number | null | undefined): boolean {
    if (userId === null || userId === undefined) return false;
    try {
      return localStorage.getItem(`${STORAGE_PREFIX}:${userId}`) === '1';
    } catch {
      return false;
    }
  }
}
