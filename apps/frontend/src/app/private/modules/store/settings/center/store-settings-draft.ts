import { Injectable, computed, inject, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import type {
  HospitalitySettings,
  StoreSettings,
} from '../../../../../core/models/store-settings.interface';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { DEFAULT_HOSPITALITY } from '../general/hospitality-defaults.constant';
import { StoreSettingsService } from '../general/services/store-settings.service';
import { sameValue } from './same-value';
import { SettingsDraftService } from './settings-draft.service';

/** Blocks of `store_settings` edited from Industria. */
export type DraftSection =
  | 'restaurant'
  | 'operations'
  | 'hospitality'
  | 'membership'
  | 'reservations'
  | 'dispatch'
  | 'carrier';

type Block = Readonly<Record<string, unknown>>;

/** What each block means while the store has not saved it: the same values General shows. */
const DEFAULTS: { readonly [S in DraftSection]: Partial<NonNullable<StoreSettings[S]>> } = {
  restaurant: {
    enable_table_checkout: false,
    block_close_without_payment: false,
    tables_auto_fire_on_add: false,
    table_search_by_categories: false,
    auto_delivery: false,
    qr_scan_behavior: 'menu_only',
    qr_auto_fire: false,
    kitchen_mode: 'virtual',
    hybrid_printing: { print_trigger: 'manual', screen_only_kds_ids: [] },
    kitchen_auto_fire: { enabled: false },
    kds_delivery_mode: 'off',
    paper_delivery_mode: 'off',
    kds_voice_enabled: false,
  },
  operations: { default_preparation_time_minutes: 15, ticket_closing_hour: 3 },
  hospitality: DEFAULT_HOSPITALITY satisfies HospitalitySettings,
  membership: { ambient_access_enabled: false },
  reservations: { allow_direct_reschedule: true, allow_bookings_without_payment: true },
  dispatch: {
    order_state_update_mode: 'on_close',
    enable_dispatch_with_remision: true,
    enable_dispatch_direct_delivery: true,
    enable_dispatch_to_pool: true,
  },
  carrier: { default_tariff: { mode: 'per_stop', amount: '0.00', currency: 'COP' } },
};

/** Blocks the server merges key by key; the others are replaced whole. */
const MERGED_BY_SERVER: ReadonlySet<DraftSection> = new Set(['restaurant', 'dispatch']);

/**
 * QUI-1228 (P8) · Unsaved changes of a page of Industria over the same store
 * settings as General and the modules. Provide it in the page.
 *
 * Only the keys the person changed are kept. On save they go over a fresh
 * read, so a change made meanwhile in the module is not undone, and no other
 * block is sent.
 */
@Injectable()
export class StoreSettingsDraft {
  private readonly api = inject(StoreSettingsService);
  private readonly toast = inject(ToastService);

  private readonly stored = signal<StoreSettings | null>(null);
  private readonly changes = signal<Partial<Record<DraftSection, Block>>>({});
  private readonly invalid = signal<ReadonlySet<string>>(new Set());
  /** What is being saved now; `null` = nothing. */
  private sent: Partial<Record<DraftSection, Block>> | null = null;
  /** As the page found it. */
  private opened: StoreSettings | null = null;

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly saving = signal(false);
  readonly dirty = computed(() => this.changesCount() > 0 || this.invalid().size > 0);
  readonly valid = computed(() => this.invalid().size === 0);
  /** Changes when the forms must show the saved values again. */
  readonly revision = signal(0);

  readonly restaurant = computed(() => this.block('restaurant'));
  readonly operations = computed(() => this.block('operations'));
  readonly hospitality = computed(() => this.block('hospitality'));
  readonly membership = computed(() => this.block('membership'));
  readonly reservations = computed(() => this.block('reservations'));
  readonly dispatch = computed(() => this.block('dispatch'));
  readonly carrier = computed(() => this.block('carrier'));

  constructor() {
    inject(SettingsDraftService).register(this);
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const settings = await this.read();
      this.opened ??= settings;
      this.stored.set(settings);
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
  }

  /** What the store had saved when the page opened; saving in between does not change it. */
  openedValue<S extends DraftSection>(section: S, key: keyof NonNullable<StoreSettings[S]> & string): unknown {
    return (this.opened?.[section] as Block | undefined)?.[key];
  }

  update<S extends DraftSection>(section: S, patch: Partial<NonNullable<StoreSettings[S]>>): void {
    const saved = this.savedBlock(section, this.stored());
    const block: Record<string, unknown> = { ...this.changes()[section] };
    for (const [key, value] of Object.entries(patch)) {
      // While it saves, going back to the old value is a change over what was sent.
      if (sameValue(value, saved[key]) && !(key in (this.sent?.[section] ?? {}))) delete block[key];
      else block[key] = value;
    }
    this.changes.update(({ [section]: _previous, ...others }) =>
      Object.keys(block).length ? { ...others, [section]: block } : others,
    );
  }

  /** A form with a value that cannot be saved keeps the bar on and blocked. */
  setValid(form: string, valid: boolean): void {
    // The forms may call it from an effect: reading here must not run it again.
    if (untracked(this.invalid).has(form) !== valid) return;
    this.invalid.update((forms) => {
      const next = new Set(forms);
      if (valid) next.delete(form);
      else next.add(form);
      return next;
    });
  }

  async save(): Promise<boolean> {
    if (this.saving()) return false;
    this.saving.set(true);
    const changes = this.changes();
    this.sent = changes;
    try {
      const current = await this.read({ latest: true });
      const payload = Object.fromEntries(
        (Object.entries(changes) as [DraftSection, Block][]).map(([section, block]) => [
          section,
          MERGED_BY_SERVER.has(section) ? block : { ...this.savedBlock(section, current), ...block },
        ]),
      ) as Partial<StoreSettings>;
      const { data } = await firstValueFrom(this.api.saveSettingsNow(payload));
      this.stored.set(data ?? { ...current, ...payload });
      // What was changed while it was saving is still unsaved. The notice comes
      // from `updateStoreSettingsSuccess$`, as in every save of store settings.
      this.settle(changes);
      return this.changesCount() === 0;
    } catch (error) {
      this.settle({});
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.saving.set(false);
    }
  }

  discard(): void {
    this.changes.set({});
    this.invalid.set(new Set());
    this.revision.update((revision) => revision + 1);
  }

  /** Ends a save: keeps only the changes that are not among the `kept` by the server. */
  private settle(kept: Partial<Record<DraftSection, Block>>): void {
    const latest = Object.entries(this.changes()) as [DraftSection, Block][];
    this.sent = null;
    this.changes.set({});
    for (const [section, block] of latest) {
      const done = kept[section] ?? {};
      this.update(
        section,
        Object.fromEntries(
          Object.entries(block).filter(([key, value]) => !(key in done) || !sameValue(value, done[key])),
        ),
      );
    }
  }

  private changesCount(): number {
    return Object.keys(this.changes()).length;
  }

  /** `latest`: before saving, an old copy would undo what the module saved meanwhile. */
  private async read({ latest = false } = {}): Promise<StoreSettings> {
    const { data } = await firstValueFrom(
      this.api.getSettings({ forceRefresh: true, allowStale: !latest }),
    );
    if (!data) throw new Error('Store settings came back empty');
    return data;
  }

  private savedBlock(section: DraftSection, settings: StoreSettings | null): Block {
    return { ...DEFAULTS[section], ...settings?.[section] };
  }

  private block<S extends DraftSection>(section: S): NonNullable<StoreSettings[S]> {
    return {
      ...this.savedBlock(section, this.stored()),
      ...this.changes()[section],
    } as NonNullable<StoreSettings[S]>;
  }
}
