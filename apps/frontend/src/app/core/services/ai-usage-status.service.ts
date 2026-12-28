import { Injectable, computed, inject, signal } from '@angular/core';

import { canManageSubscription } from '../guards/subscription-management.guard';
import { AuthFacade } from '../store/auth/auth.facade';
import {
  AiPoolStatusView,
  SubscriptionAccessService,
} from './subscription-access.service';

/** Opening the same popover twice in a row does not ask the server again. */
const FRESH_MS = 60_000;

interface Snapshot {
  store_id: number | null;
  pool: AiPoolStatusView | null;
  read_at: number;
}

/**
 * QUI-1476 — how much of the store's AI is used, read once and shared by the
 * Vex bar, the user menu, the plan chip and «Uso de IA».
 */
@Injectable({ providedIn: 'root' })
export class AiUsageStatusService {
  private readonly access = inject(SubscriptionAccessService);
  private readonly auth = inject(AuthFacade);

  private readonly snapshot = signal<Snapshot | null>(null);
  private readonly failed_store = signal<number | null | undefined>(undefined);
  private in_flight: { store_id: number | null; done: Promise<void> } | null = null;

  private readonly store_id = computed<number | null>(
    () => this.auth.userStore()?.id ?? null,
  );
  /** Switching store never shows the usage of the previous one. */
  private readonly current = computed(() => {
    const snapshot = this.snapshot();
    return snapshot?.store_id === this.store_id() ? snapshot : null;
  });

  readonly loaded = computed(() => this.current() !== null);
  readonly failed = computed(
    () => !this.loaded() && this.failed_store() === this.store_id(),
  );
  /** `null` also when the plan has no AI. */
  readonly pool = computed<AiPoolStatusView | null>(() => {
    const pool = this.current()?.pool;
    return pool?.tier ? pool : null;
  });
  readonly canManagePlan = computed(() => canManageSubscription(this.auth));

  /** Reads it unless it was just read and no window has renewed since. */
  ensure(): Promise<void> {
    const current = this.current();
    const now = Date.now();
    const renewed = current?.pool?.windows.some(
      (w) => w.resets_at && new Date(w.resets_at).getTime() <= now,
    );
    if (current && !renewed && now - current.read_at < FRESH_MS) {
      return Promise.resolve();
    }
    return this.refresh();
  }

  refresh(): Promise<void> {
    const store_id = this.store_id();
    if (this.in_flight?.store_id === store_id) return this.in_flight.done;
    const done = this.read(store_id).finally(() => {
      if (this.in_flight?.done === done) this.in_flight = null;
    });
    this.in_flight = { store_id, done };
    return done;
  }

  private async read(store_id: number | null): Promise<void> {
    const report = await this.access.getAiUsageReport();
    // The read failed, whole or only the AI: the last known usage stays.
    if (report.periodStart === null || report.ai_pool_unread) {
      this.failed_store.set(store_id);
      return;
    }
    this.failed_store.set(undefined);
    this.snapshot.set({ store_id, pool: report.ai_pool ?? null, read_at: Date.now() });
  }
}
