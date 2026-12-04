import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { FiscalOperationsService } from '../../private/modules/fiscal-operations/services/fiscal-operations.service';
import {
  EmissionPending,
  PendingFamily,
  PendingItem,
  flattenPending,
  groupPendingByFamily,
} from '../models/fiscal-pending.model';

export type FiscalPendingScope = 'store' | 'organization';

/** Misma vigencia que el caché del backend (60 s). */
const FRESH_FOR_MS = 60_000;

/**
 * F5-R16 · Única fuente de los pendientes de emisión en el front (DT-5): pide
 * `config-checklist` (tienda u organización según el panel) y los expone como
 * signal. No recalcula nada: el backend manda.
 */
@Injectable({ providedIn: 'root' })
export class FiscalPendingService {
  private readonly operations = inject(FiscalOperationsService);

  readonly emissionPending = signal<EmissionPending>({});
  readonly loading = signal(false);
  readonly loaded = signal(false);
  readonly error = signal<string | null>(null);

  /** Todos los pendientes, en el orden estable de los grupos. */
  readonly items = computed<PendingItem[]>(() => flattenPending(this.emissionPending()));

  private loadedAt = 0;
  private loadedKey: string | null = null;

  itemsFor(families: readonly PendingFamily[] | undefined): PendingItem[] {
    return flattenPending(this.emissionPending(), families);
  }

  /** Pide el checklist ya mismo y reemplaza los pendientes. */
  async refresh(scope: FiscalPendingScope, storeId?: number | null): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const response = await firstValueFrom(
        this.operations.getConfigChecklist(scope, storeId ?? null),
      );
      this.emissionPending.set(response?.data?.emission_pending ?? {});
      this.loaded.set(true);
      this.loadedAt = Date.now();
      this.loadedKey = `${scope}:${storeId ?? 'none'}`;
    } catch {
      this.error.set('No se pudo cargar lo que falta para emitir.');
    } finally {
      this.loading.set(false);
    }
  }

  /** Pide solo si no hay datos de este contexto o tienen más de 60 s. */
  async ensureFresh(scope: FiscalPendingScope, storeId?: number | null): Promise<void> {
    const key = `${scope}:${storeId ?? 'none'}`;
    const fresh =
      this.loaded() && this.loadedKey === key && Date.now() - this.loadedAt < FRESH_FOR_MS;
    if (fresh || this.loading()) return;
    await this.refresh(scope, storeId);
  }

  /** Respuesta de `finalize`: ya trae la lista, se refleja sin otra petición. */
  setFromFinalize(pending: readonly PendingItem[] | null | undefined): void {
    this.emissionPending.set(groupPendingByFamily(pending ?? []));
    this.loaded.set(true);
    this.loadedAt = Date.now();
  }

  /** Operación fiscal ya pidió el checklist: reutiliza su `emission_pending`. */
  setFromChecklist(emissionPending: EmissionPending | null | undefined): void {
    this.emissionPending.set(emissionPending ?? {});
    this.loaded.set(true);
    this.loadedAt = Date.now();
  }

  /** Fuerza el siguiente `ensureFresh` a pedir de nuevo (tras guardar algo). */
  invalidate(): void {
    this.loadedAt = 0;
  }
}
