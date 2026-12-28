import { Injectable, computed, inject, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import type { StoreSettings } from '../../../../../core/models/store-settings.interface';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { StoreSettingsService } from '../general/services/store-settings.service';
import { SettingsDraftService } from './settings-draft.service';

type Tree = Readonly<Record<string, unknown>>;

/**
 * Blocks the server merges key by key: only what changed is sent. The others are replaced whole.
 * `app` carries a name of its own that can be older than the store's: sending it back renames the store.
 */
const MERGED_BY_SERVER: ReadonlySet<string> = new Set(['app', 'apps', 'invoicing', 'notifications', 'voice']);

/**
 * What a block needs next to the changed value when the store never saved it:
 * the same values General sends. They never replace a saved one.
 */
const COMPANIONS: Readonly<Record<string, Tree>> = {
  promotions: {
    evaluation_strategy: 'winner_takes_all',
    max_combined_discount_percentage: 50,
    allow_order_promo_stacking: true,
    exclude_tier_priced_lines: false,
    enable_high_conversion_ui: true,
  },
  'services.local_address': { country_code: 'CO' },
  'pos.tips': { suggested_enabled: false, suggested_type: 'percentage', suggested_value: 10 },
  'pos.scale': { enabled: false, allow_manual_weight_entry: true, default_weight_unit: 'kg' },
  'pos.scale.device': { baud_rate: 9600, data_bits: 8, stop_bits: 1, parity: 'none', protocol: 'generic' },
  'pos.barcode_scanner.variable_barcodes': { enabled: false, formats: [] },
};

const isTree = (value: unknown): value is Tree =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function readPath(source: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((node, key) => (isTree(node) ? node[key] : undefined), source);
}

export function writePath(source: unknown, path: string, value: unknown): Tree {
  const [key, ...rest] = path.split('.');
  const node = isTree(source) ? source : {};
  return { ...node, [key]: rest.length ? writePath(node[key], rest.join('.'), value) : value };
}

/** `null`, absent and `''` are the same «not set» for the person. */
const blank = (value: unknown): unknown => (value === undefined || value === '' ? null : value);
const same = (a: unknown, b: unknown): boolean =>
  blank(a) === blank(b) || JSON.stringify(blank(a)) === JSON.stringify(blank(b));

export type BrandImage = 'logo' | 'favicon';

/**
 * QUI-1228 (T5) · Unsaved changes of one page of Configuración over the store
 * settings. Provide it in the page.
 *
 * It keeps only the values the person changed (`pos.tips.enabled` → `true`).
 * On save they go over a fresh read, so neither the rest of the block nor a
 * change made meanwhile in another screen is touched.
 */
@Injectable()
export class SettingsEditorStore {
  private readonly api = inject(StoreSettingsService);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);

  readonly stored = signal<StoreSettings | null>(null);
  private readonly changes = signal<ReadonlyMap<string, unknown>>(new Map());
  private readonly images = signal<ReadonlyMap<BrandImage, File>>(new Map());
  private readonly invalid = signal<ReadonlySet<string>>(new Set());

  readonly error = signal<string | null>(null);
  readonly saving = signal(false);
  readonly dirty = computed(() => this.changes().size > 0 || this.invalid().size > 0);
  readonly valid = computed(() => this.invalid().size === 0);
  /** Some value differs from the saved one. */
  readonly changed = computed(() => this.changes().size > 0);
  /** Grows when the fields must show the saved values again. */
  readonly revision = signal(0);

  /** Asked before saving; `false` keeps everything unsaved. */
  confirmSave: () => Promise<boolean> = () => Promise.resolve(true);

  constructor() {
    inject(SettingsDraftService).register(this);
    void this.load();
  }

  /** What the page shows: the unsaved value, the saved one, or what an absent one means. */
  value<T>(path: string, fallback?: T): T {
    const changes = this.changes();
    if (changes.has(path)) return changes.get(path) as T;
    return (readPath(this.stored(), path) ?? fallback) as T;
  }

  savedValue(path: string): unknown {
    return readPath(this.stored(), path);
  }

  set(path: string, value: unknown, fallback?: unknown): void {
    const saved = readPath(this.stored(), path) ?? fallback;
    this.changes.update((changes) => {
      const next = new Map(changes);
      if (same(value, saved)) next.delete(path);
      else next.set(path, value);
      return next;
    });
  }

  /**
   * A field with a value that cannot be saved keeps the bar on and blocked.
   * Each control needs its own `field`. Effects can call it without depending on the others.
   */
  setValid(field: string, valid: boolean): void {
    if (untracked(this.invalid).has(field) !== valid) return;
    this.invalid.update((fields) => {
      const next = new Set(fields);
      if (valid) next.delete(field);
      else next.add(field);
      return next;
    });
  }

  /** The image shows at once and is uploaded on save; `null` removes it. */
  setImage(kind: BrandImage, image: { file: File; preview: string } | null): void {
    this.images.update((images) => {
      const next = new Map(images);
      if (image) next.set(kind, image.file);
      else next.delete(kind);
      return next;
    });
    this.set(`app.${kind}_url`, image?.preview ?? null);
  }

  async load(): Promise<void> {
    this.error.set(null);
    try {
      this.show(await this.read());
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    }
  }

  async save(): Promise<boolean> {
    if (this.saving() || !this.valid() || !(await this.confirmSave())) return false;
    this.saving.set(true);
    try {
      const changes = await this.withUploadedImages(this.changes());
      const current = await this.read({ allowStale: false });
      // It also tells the person «Ajustes guardados».
      const { data } = await firstValueFrom(this.api.saveSettingsNow(this.payload(current, changes)));
      this.changes.set(new Map());
      this.images.set(new Map());
      // The canonical values, with the image links already signed.
      this.show(await this.read().catch(() => data));
      return true;
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.saving.set(false);
    }
  }

  discard(): void {
    this.changes.set(new Map());
    this.images.set(new Map());
    this.invalid.set(new Set());
    this.revision.update((revision) => revision + 1);
  }

  private show(settings: StoreSettings): void {
    this.stored.set(settings);
    this.revision.update((revision) => revision + 1);
    // The sidebar paints these two from the session.
    this.auth.updateStoreLogo(settings.general?.logo_url ?? null);
    if (settings.store_slug) this.auth.updateStoreSlug(settings.store_slug);
  }

  private async read(options: { allowStale?: boolean } = {}): Promise<StoreSettings> {
    const { data } = await firstValueFrom(this.api.getSettings({ forceRefresh: true, ...options }));
    if (!data) throw new Error('Store settings came back empty');
    return data;
  }

  private async withUploadedImages(changes: ReadonlyMap<string, unknown>): Promise<Map<string, unknown>> {
    const next = new Map(changes);
    const logo = this.images().get('logo');
    const favicon = this.images().get('favicon');
    if (logo) next.set('app.logo_url', (await firstValueFrom(this.api.uploadStoreLogo(logo))).key);
    if (favicon) next.set('app.favicon_url', (await firstValueFrom(this.api.uploadStoreFavicon(favicon))).key);
    // One logo of the business in two blocks: the panel's and the one of the store.
    if (next.has('app.logo_url')) next.set('general.logo_url', next.get('app.logo_url'));
    return next;
  }

  private payload(current: StoreSettings, changes: ReadonlyMap<string, unknown>): Partial<StoreSettings> {
    let payload: Tree = {};
    for (const [path, value] of changes) {
      const [section] = path.split('.');
      if (!(section in payload) && !MERGED_BY_SERVER.has(section)) {
        const saved = readPath(current, section);
        if (saved !== undefined) payload = { ...payload, [section]: saved };
      }
      payload = this.withCompanions(payload, path);
      payload = writePath(payload, path, value);
    }
    return payload as Partial<StoreSettings>;
  }

  private withCompanions(payload: Tree, path: string): Tree {
    return Object.entries(COMPANIONS).reduce((next, [block, values]) => {
      if (!path.startsWith(`${block}.`)) return next;
      const saved = readPath(next, block);
      return writePath(next, block, { ...values, ...(isTree(saved) ? saved : {}) });
    }, payload);
  }
}
