import { Injectable, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';

import { AuthFacade } from '../auth/auth.facade';
import { TipPolicy, resolveTipPolicy } from '../../utils/tip-policy.util';
import { selectStoreSettings } from '../auth/auth.selectors';
import {
  StoreSettings,
  PosSettings,
  CheckoutSettings,
  DispatchSettings,
  NotificationsSettings,
  ReceiptsSettings,
  VexiSettings,
} from '../../models/store-settings.interface';

/**
 * Runtime-reactive view of the active store's settings.
 *
 * Single subscription to `selectStoreSettings` is bridged to a signal here so
 * components can read derived slices via `computed()` without each one piping
 * its own observable. NgRx remains the source of truth; this facade only
 * provides ergonomic, zoneless-friendly access.
 *
 * The shape stored in NgRx is the JSON returned by the settings endpoint, which
 * may include keys not yet typed in `StoreSettings` (e.g. `branding`,
 * `publication`, `ecommerce`, `module_flows`). We accept that and expose them
 * as loose `Record<string, any>` slices.
 */
/** Mirror of the backend `FontsSettings` (`store-settings.interface.ts`). */
export interface StoreFontsSettings {
  primary?: string | null;
  secondary?: string | null;
  headings?: string | null;
}

type ExtendedStoreSettings = StoreSettings & {
  branding?: Record<string, any> | null;
  publication?: Record<string, any> | null;
  ecommerce?: Record<string, any> | null;
  module_flows?: Record<string, any> | null;
  /** Store typography (`settings.fonts`, a sibling of `branding`, not inside it). */
  fonts?: StoreFontsSettings | null;
  /**
   * Master switch for the Vex agent. Declared here — not in
   * `StoreSettings` — until the backend `vex` settings block (wave 2) lands
   * with its typed frontend mirror; then this moves to the interface next to
   * `VexiSettings` and this line goes away.
   */
  vex?: { enabled?: boolean; floating_avatar?: boolean } | null;
};

@Injectable({ providedIn: 'root' })
export class StoreSettingsFacade {
  private store = inject(Store);
  private authFacade = inject(AuthFacade);

  readonly settings = toSignal<ExtendedStoreSettings | null>(
    this.store.select(selectStoreSettings) as any,
    { initialValue: null },
  );

  readonly pos = computed<PosSettings | null>(
    () => this.settings()?.pos ?? null,
  );

  /** QUI-1375 · Apagada: no se consulta nada de Asistencia ni se pide GPS. */
  readonly attendanceEnabled = computed(
    () => this.settings()?.attendance?.enabled === true,
  );

  /** Política de propinas efectiva (`pos.tips` + default por industria). */
  readonly tipPolicy = computed<TipPolicy>(() =>
    resolveTipPolicy(this.pos()?.tips, this.authFacade.isRestaurant()),
  );

  /**
   * Phase D.2 — canonical customer-required policy source.
   *
   * `settings.checkout.require_customer_data` is the SOLE authoritative
   * setting for "every POS order must have a customer". It is NOT derived
   * from `pos.allow_anonymous_sales`, which represents a different axis
   * (cashier-tunable anonymous flow on the cashier). Components that need to
   * decide whether to gate the create/update UI read this signal directly.
   */
  readonly checkout = computed<CheckoutSettings | null>(
    () => this.settings()?.checkout ?? null,
  );

  /**
   * IANA timezone of the active store, e.g. `America/Bogota`.
   *
   * Source: `settings.general.timezone` (the JSON mirror this facade already
   * exposes via `selectStoreSettings`). Falls back to `America/Bogota` — the
   * same default the backend's `DEFAULT_STORE_TIMEZONE`
   * (`store-timezone.util.ts`) uses — so a store whose settings haven't
   * loaded yet, or that never persisted one, still dates fiscal documents
   * consistently instead of falling through to the browser's local zone.
   *
   * Order-truth-and-invoice-tz-plan, Step 9: single source every invoicing
   * screen reads for `formatStoreDate`/`formatStoreDateTime`/`storeToday`.
   */
  readonly timezone = computed<string>(
    () => this.settings()?.general?.timezone || 'America/Bogota',
  );

  readonly branding = computed<Record<string, any> | null>(
    () => this.settings()?.branding ?? null,
  );

  /** Store typography: `settings.fonts` (e.g. `{ primary: 'Inter, sans-serif' }`). */
  readonly fonts = computed<StoreFontsSettings | null>(
    () => this.settings()?.fonts ?? null,
  );

  readonly publication = computed<Record<string, any> | null>(
    () => this.settings()?.publication ?? null,
  );

  readonly ecommerce = computed<Record<string, any> | null>(
    () => this.settings()?.ecommerce ?? null,
  );

  readonly notifications = computed<NotificationsSettings | null>(
    () => this.settings()?.notifications ?? null,
  );

  /** Print/delivery preferences for receipts, POS tickets and invoices. */
  readonly receipts = computed<ReceiptsSettings | null>(
    () => this.settings()?.receipts ?? null,
  );

  /** Dispatch behavior: state-update mode plus QUI-844 method toggles. */
  readonly dispatch = computed<DispatchSettings | null>(
    () => this.settings()?.dispatch ?? null,
  );

  readonly modules = computed<Record<string, any> | null>(
    () => this.settings()?.module_flows ?? null,
  );

  /** Raw Vexi block. `null` when the store never persisted the switch. */
  readonly vexi = computed<VexiSettings | null>(
    () => this.settings()?.vexi ?? null,
  );

  /**
   * Whether this store switched the Vexi assistant on.
   *
   * Absent block means disabled. Vexi acts on the merchant's own data, so it
   * only shows up where an owner or admin turned it on for that store — never
   * because of a default the tenant never saw. Only an explicit `true` mounts
   * the dock.
   *
   * Must apply the same rule as `VexiEnabledGuard` on the backend. If this side
   * is the more permissive of the two, the dock renders against endpoints that
   * refuse it and the assistant reads as broken rather than off.
   */
  readonly vexiEnabled = computed<boolean>(
    () => this.settings()?.vexi?.enabled === true,
  );

  /** Vexi público (F2): same explicit-`true` rule as the backend endpoints. */
  readonly vexiPublicEnabled = computed<boolean>(
    () => this.settings()?.vexi_public?.enabled === true,
  );

  /**
   * Which engine answers a voice turn.
   *
   * N5: realtime voice is retired, so the only engine is `pipeline`. Any stored
   * `vexi.voice_engine` value (including `'realtime'`) is ignored and treated as
   * `pipeline`; the stored key is left untouched in the settings JSON.
   */
  readonly vexiVoiceEngine = computed<'pipeline'>(() => 'pipeline');

  /** Raw Vex block. `null` when the store never persisted the switch. */
  readonly vex = computed<{ enabled?: boolean } | null>(
    () => this.settings()?.vex ?? null,
  );

  /**
   * Whether this store switched the Vex agent on.
   *
   * Same fail-closed rule as `vexiEnabled`: absent block means disabled, only
   * an explicit `true` mounts the entry points (`/admin/vex`, header button).
   * The two switches are independent — enabling Vexi never enables Vex.
   *
   * Must apply the same rule as `VexEnabledGuard` on the backend. If this side
   * is the more permissive of the two, the Vex view renders against endpoints
   * that refuse it and the agent reads as broken rather than off.
   */
  readonly vexEnabled = computed<boolean>(
    () => this.settings()?.vex?.enabled === true,
  );

  /**
   * Floating Vex avatar (agentes-admin S3): only an explicit `true` shows it,
   * and only while Vex itself is on — an avatar that links to a view the
   * guard refuses would read as broken.
   */
  readonly vexFloatingAvatar = computed<boolean>(
    () =>
      this.vexEnabled() && this.settings()?.vex?.floating_avatar === true,
  );
}
