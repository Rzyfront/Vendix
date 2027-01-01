import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';
import { persistedSettingPath, withPersistedSetting } from './persisted-setting';
import { pageSaveBlocker } from './page-save-blocker';

import {
  StoreSettingsRequestOptions,
  StoreSettingsService,
} from './store-settings.service';
import {
  HospitalitySettings,
  PRINT_DEFAULTS,
  PrintFormat,
  PrintingSettings,
  ReceiptsSettings,
  StoreSettings,
} from '../../../../../../core/models/store-settings.interface';
import { InvoicingService } from '../../../invoicing/services/invoicing.service';
import type { DianEmissionStatus } from '../../../invoicing/interfaces/invoice.interface';
import { enabledDispatchMethods } from '../../../orders/utils/order-dispatch.util';
import type { DispatchSettings } from '../components/dispatch-settings-form/dispatch-settings-form.component';
import type { EmissionStage } from '../components/receipts-settings-form/receipts-settings-form.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { StoreSlugStatus } from '../../../../../../shared/utils/store-slug-availability.validator';
import { isUnchangedStoreSlug } from '../../../../../../shared/utils/store-slug.util';
import {
  confirmStoreSlugChange,
  detectStoreSlugChange,
} from '../../../../../../shared/utils/store-slug-change-confirm';
import { DialogService, UNSAVED_CHANGES_DIALOG } from '../../../../../../shared/components/dialog/dialog.service';
import type {
  StickyHeaderActionButton,
  StickyHeaderBadgeColor,
} from '../../../../../../shared/components/sticky-header/sticky-header.component';
import { ConfigFacade } from '../../../../../../core/store/config';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { panelHour } from '../../../../../../shared/utils/panel-reading.util';

/**
 * Estado compartido de Configuración General.
 *
 * **No es `providedIn: 'root'` a propósito.** Se provee en la ruta del shell
 * (`general-settings.routes.ts`), así que su ciclo de vida es el de la pantalla:
 * el borrador sin guardar sobrevive al cambio de pestaña —que ahora es una
 * navegación real y desmonta la página anterior— y muere al salir del módulo.
 *
 * Antes todo esto vivía en `GeneralSettingsComponent`, cuando las 13 secciones
 * estaban apiladas en una sola vista. Al partirlas en rutas hijas, dejar el
 * estado en el componente habría significado perder los cambios pendientes en
 * cada clic de pestaña.
 *
 * OJO con el ciclo de vida: el router cachea el inyector de la ruta en
 * `route._injector` y no lo destruye al salir, así que esta instancia sobrevive
 * a la navegación y su `DestroyRef` nunca dispara. De eso se ocupa `init()`,
 * que resetea el estado transitorio en cada montaje del shell.
 */
@Injectable()
export class GeneralSettingsStore {
  private readonly destroyRef = inject(DestroyRef);
  private readonly settingsService = inject(StoreSettingsService);
  private readonly toastService = inject(ToastService);
  private readonly configFacade = inject(ConfigFacade);
  private readonly authFacade = inject(AuthFacade);
  private readonly invoicingService = inject(InvoicingService);
  private readonly dialogService = inject(DialogService);

  // ─── Estado base ────────────────────────────────────────

  readonly settings = signal<StoreSettings>({} as StoreSettings);
  readonly isLoading = signal(true);
  readonly settingsLoaded = signal(false);
  readonly isSaving = signal(false);
  readonly hasUnsavedChanges = signal(false);
  /**
   * Notification flow lists (by audience) that could not be read again after a
   * change: the settings bound to a flow may be old here, so «Guardar Cambios»
   * waits until the list is read again (QUI-1196).
   */
  private readonly staleFlowAudiences = signal<ReadonlySet<string>>(new Set());
  readonly flowsStale = computed(() => this.staleFlowAudiences().size > 0);
  /**
   * Notification flows (by audience) with recipients, params or WhatsApp
   * variables edited and not saved. They are saved per flow, not by
   * «Guardar Cambios»: leaving the screen asks before dropping them (QUI-1196).
   */
  private readonly flowDraftCounts = signal<Readonly<Record<string, number>>>({});
  readonly flowDraftCount = computed(() =>
    Object.values(this.flowDraftCounts()).reduce((sum, count) => sum + count, 0),
  );
  readonly hasFlowDrafts = computed(() => this.flowDraftCount() > 0);
  /**
   * Notification flow saves (a flow or a group action) still on their way:
   * «Guardar Cambios» waits so the `notifications` section never travels with
   * a value the flow is about to change (QUI-1196).
   */
  private readonly flowSavesInFlightCount = signal(0);
  readonly flowSavesInFlight = this.flowSavesInFlightCount.asReadonly();

  beginFlowSave(): void {
    this.flowSavesInFlightCount.update((n) => n + 1);
  }

  endFlowSave(): void {
    this.flowSavesInFlightCount.update((n) => Math.max(0, n - 1));
  }
  readonly lastSaved = signal<Date | null>(null);

  readonly storeAppUrl = signal<string | null>(null);

  readonly showTemplates = signal(false);
  readonly templates = signal<any[]>([]);

  readonly pendingAppLogo = signal<{ file: File; preview: string } | null>(null);
  readonly pendingAppFavicon = signal<{ file: File; preview: string } | null>(
    null,
  );

  /**
   * `true` cuando se navega desde el dominio de Vendix y no desde el dominio
   * propio de la tienda. Es un `computed` y no un `effect` que escribe una
   * señal: `getCurrentConfig()` ya lee la señal `appConfig` del facade, así que
   * derivarlo es reactivo por sí solo y no arriesga el ciclo lee-y-escribe.
   */
  readonly isVendixDomain = computed(
    () => !!this.configFacade.getCurrentConfig()?.domainConfig?.isVendixDomain,
  );

  /**
   * True cuando la tienda activa es un restaurante. Gatea la pestaña "Mesas".
   * La fuente de verdad es la cascada de industrias que resuelve
   * `AuthFacade.isRestaurant` (settings → login → []).
   */
  readonly isRestaurant = this.authFacade.isRestaurant;

  /** True cuando la tienda activa es un hotel. Gatea la pestaña "Hotelería". */
  readonly isHospitality = this.authFacade.isHospitality;

  /**
   * True cuando la tienda activa es un gimnasio. Gatea la sección "Zona Fit"
   * dentro de Logística. Misma cascada que `isRestaurant`.
   */
  readonly isGym = this.authFacade.isGym;

  // ─── Puente con el formulario de Identidad ──────────────

  /**
   * Valor actual del sub-formulario `services` del `GeneralSettingsForm`.
   *
   * Se SIEMBRA desde el settings que devuelve el backend, no sólo desde el
   * formulario. Antes el padre lo leía por `viewChild` en el momento de
   * guardar; con rutas hijas la pestaña Negocio puede estar desmontada (o no
   * haberse montado nunca) y `services` no viajaría en el payload, borrando la
   * dirección persistida al guardar desde cualquier otra pestaña.
   */
  readonly servicesValue = signal<any>(null);

  /**
   * Validez del `GeneralSettingsForm`. `null` = desconocida (nunca se montó),
   * y en ese caso el guardado NO valida — comportamiento idéntico al de antes,
   * cuando `viewChild()` devolvía `undefined` y la validación se salteaba.
   */
  readonly generalFormValid = signal<boolean | null>(null);

  /**
   * Contador que el formulario de Identidad observa para marcar todos sus
   * controles como touched+dirty. Es un contador y no un booleano para que dos
   * intentos de guardado seguidos vuelvan a pintar los errores.
   */
  readonly markTouchedRequest = signal(0);

  /**
   * Contador que el shell observa para navegar a la pestaña Negocio. El store
   * no puede navegar por sí mismo: se provee en la ruta, así que su inyector
   * no ve el `ActivatedRoute` del shell y navegar en absoluto acoplaría el
   * store al prefijo `/admin`.
   */
  readonly focusBusinessTabRequest = signal(0);

  // ─── Estado de emisión electrónica ──────────────────────

  /**
   * Estado real de emisión, de `GET dian-config/emission-status`.
   *
   * Antes se derivaba de `fiscal_status.invoicing.state` (ACTIVE o LOCKED), que
   * sólo significa que el wizard fiscal se completó. Una tienda con su set de
   * pruebas DIAN pendiente veía "Facturación electrónica activa" y perdía los
   * controles de recibo de venta que debe seguir usando hasta que la
   * habilitación llegue a producción.
   */
  private readonly emissionStatus = signal<DianEmissionStatus | null>(null);

  readonly electronicInvoicingActive = computed(
    () => this.emissionStatus()?.is_live === true,
  );

  /**
   * `pending` = HAY configuración DIAN pero todavía no emite, así que la
   * sección conserva los controles de recibo y explica el trámite. `receipts` =
   * nada configurado (también el fallback cuando el estado no se puede leer, que
   * nunca debe pasar una tienda a sólo-factura en silencio).
   */
  readonly emissionStage = computed<EmissionStage>(() => {
    const status = this.emissionStatus();
    if (!status) return 'receipts';
    if (status.is_live) return 'live';
    return status.configuration_id ? 'pending' : 'receipts';
  });

  readonly emissionReason = computed(
    () => this.emissionStatus()?.reason ?? null,
  );

  readonly emissionBlockers = computed(() =>
    (this.emissionStatus()?.blockers ?? []).map((blocker) => ({
      label: blocker.label,
      action: blocker.action,
    })),
  );

  // ─── Derivados del bloque `receipts` ────────────────────

  /** El bloque `receipts` tal como lo esperan los dos formularios que lo editan. */
  readonly receiptsSettings = computed<ReceiptsSettings | undefined>(
    () => this.settings().receipts,
  );

  /** `pos.auto_print_receipt`, editado también desde la sección Recibos. */
  readonly posAutoPrint = computed(
    () => this.settings().pos?.auto_print_receipt ?? false,
  );

  /**
   * Formato que debe renderizar la vista previa del tiquete POS, resuelto por
   * la misma cascada que usa la pantalla de impresión: `printing.pos_ticket` →
   * clave plana deprecada → `PRINT_DEFAULTS`. La sección Recibos ya no edita el
   * formato — sólo lo previsualiza —, así que una copia local rancia mostraría
   * un documento que la impresora nunca produciría.
   */
  readonly posTicketPrintFormat = computed<PrintFormat>(() => {
    const receipts = this.settings().receipts;
    return (
      receipts?.printing?.pos_ticket?.format ??
      receipts?.pos_ticket_format ??
      PRINT_DEFAULTS.pos_ticket.format
    );
  });

  readonly invoicePrintFormat = computed<PrintFormat>(() => {
    const receipts = this.settings().receipts;
    return (
      receipts?.printing?.invoice?.format ??
      receipts?.invoice_format ??
      PRINT_DEFAULTS.invoice.format
    );
  });

  /**
   * ADR-7: Habilitar tiquete de despacho globalmente. Default true para que
   * las tiendas nuevas puedan imprimirlo manual sin tocar settings. Phase E.1/E.2
   * consumen este signal como guard del POS auto y del botón manual.
   */
  readonly printDispatchTicketEnabled = computed(
    () => this.settings().receipts?.print_dispatch_ticket_enabled ?? true,
  );

  /**
   * ADR-7: Auto-imprimir tiquete de despacho junto con POS/factura cuando la
   * venta incluye envío y `shipping_method !== 'direct_delivery'`. Default
   * false (opt-in por admin).
   */
  readonly printDispatchTicketAutoWithPos = computed(
    () => this.settings().receipts?.print_dispatch_ticket_auto_with_pos ?? false,
  );

  /**
   * ADR-7: Auto-imprimir tiquete de despacho al confirmar una venta postventa.
   * Default false (opt-in por admin). La key técnica conserva `_on_postventa`.
   * Se lee cast porque la key aún no está tipada en el modelo de core fuera de
   * alcance de este step (mismo patrón que `(this.settings() as any).shipping`).
   */
  readonly printDispatchTicketAutoOnPostventa = computed(
    () =>
      (this.settings().receipts as any)?.print_dispatch_ticket_auto_on_postventa ??
      false,
  );

  /**
   * Decisión del usuario 2026-08-31: opt-in por admin para que el tiquete
   * de despacho funcione como tiquete de reclamo en ventas de mostrador
   * (`direct_delivery`) y para llevar (`pickup`). Enmienda al ADR-6;
   * default `false`. El POS y el detalle de la orden pasan este flag al
   * predicado `shouldAutoPrintDispatchTicket` que vive en
   * `shared/services/print/dispatch-ticket-autoprint.ts`.
   */
  readonly printDispatchTicketOnCounter = computed(
    () => this.settings().receipts?.print_dispatch_ticket_on_counter ?? false,
  );

  // ─── Cabecera sticky ────────────────────────────────────

  readonly badgeText = computed(() =>
    this.hasUnsavedChanges() ? 'Pendiente de Guardar' : 'Sincronizado',
  );

  readonly badgeColor = computed<StickyHeaderBadgeColor>(() =>
    this.hasUnsavedChanges() ? 'yellow' : 'green',
  );

  readonly badgePulse = computed(() => this.hasUnsavedChanges());

  readonly metadataContent = computed(() =>
    this.lastSaved() ? `Último guardado: ${this.formatLastSaved()}` : '',
  );

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => [
    {
      id: 'reset',
      label: 'Restablecer',
      variant: 'outline-danger',
      icon: 'rotate-ccw',
    },
    {
      id: 'save',
      label: 'Guardar Cambios',
      variant: 'primary',
      icon: 'save',
      loading: this.isSaving(),
      // QUI-1003 r2 — tampoco se guarda mientras el slug se verifica o si
      // no pasó la verificación (formato o único en la organización).
      disabled:
        (!this.hasUnsavedChanges() && !this.isSaving()) ||
        this.generalSlugStatus() !== 'valid' ||
        this.flowsStale() ||
        this.flowSavesInFlight() > 0,
    },
  ]);

  // ─── Comandos ───────────────────────────────────────────

  /**
   * Carga inicial de la pantalla. La llama el shell en su constructor, o sea
   * una vez por montaje del módulo.
   *
   * **Resetea el estado transitorio a propósito.** El router CACHEA el inyector
   * de una ruta con `providers` en el propio objeto de configuración
   * (`route._injector`, creado una sola vez) y NO lo destruye al desactivarla:
   * la MISMA instancia de este store atiende la próxima visita. Sin el reset se
   * volvería con el badge "Pendiente de Guardar" de la visita anterior, sin
   * spinner de carga, y —lo grave— con un `focusBusinessTabRequest` viejo que el
   * effect del shell interpretaría como una petición nueva y secuestraría un
   * deep-link a otra pestaña.
   */
  init(): void {
    this.isLoading.set(true);
    this.settingsLoaded.set(false);
    this.hasUnsavedChanges.set(false);
    this.lastSaved.set(null);
    this.pendingAppLogo.set(null);
    this.pendingAppFavicon.set(null);
    this.markTouchedRequest.set(0);
    this.focusBusinessTabRequest.set(0);
    // Validez desconocida hasta que el formulario de Identidad se monte y la
    // publique — igual que un componente recién creado.
    this.generalFormValid.set(null);
    this.generalSlugStatus.set('valid');

    // forceRefresh: true también en el montaje — la cache de 60s devolvería la
    // respuesta rancia previa al guardado tras navegar, y el formulario se
    // volvería a montar sin la sub-sección `services` persistida.
    this.loadSettings({ forceRefresh: true });
    this.resolveStoreAppUrl();
    this.loadEmissionStatus();
  }

  loadSettings(options: StoreSettingsRequestOptions = {}): void {
    this.settingsService
      .getSettings(options)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const data = { ...(response.data as StoreSettings) };
          if ((data as any).shipping) {
            delete (data as any).shipping;
          }
          // QUI-1003 r4 — el backend manda el slug en `store_slug`, fuera de
          // `general` (la app móvil reenvía `general` completo y no debe
          // reenviar el slug). Aquí se copia a `general.slug` para el
          // formulario; sólo uno distinto al guardado se verifica y se envía.
          const storeSlug = data.store_slug ?? null;
          delete data.store_slug;
          data.general = { ...data.general, slug: storeSlug ?? undefined };
          this.persistedSlug.set(storeSlug);
          this.settings.set(data);
          this.forgotDispatchMethod = false;
          this.isLoading.set(false);
          this.hasUnsavedChanges.set(false);
          this.settingsLoaded.set(true);

          // El payload persistido es la semilla de `services`: garantiza que la
          // dirección viaje en el próximo guardado aunque el usuario nunca abra
          // la pestaña Negocio.
          this.servicesValue.set((data as any).services ?? null);

          // QUI-289 — el sidebar (y el header móvil) pintan el logo desde
          // `user.store.logo_url` del snapshot de auth, que sólo se hidrataba en
          // login: guardar un logo nuevo persistía bien pero el panel seguía
          // mostrando el viejo hasta re-loguear. Este GET es la fuente
          // autoritativa — el backend firma la clave S3 aquí —, así que cada
          // lectura canónica (montaje, post-guardado, post-reset) resincroniza el
          // snapshot. `null` es válido: significa que la tienda quedó sin logo.
          this.authFacade.updateStoreLogo(data.general?.logo_url ?? null);

          // QUI-1003 — lo mismo para el slug que pinta el sidebar: tras guardar
          // uno nuevo, esta re-lectura lo lleva al snapshot sin recargar.
          if (storeSlug) {
            this.authFacade.updateStoreSlug(storeSlug);
          }
        },
        error: (error) => {
          console.error('Error loading settings:', error);
          this.toastService.error('Error loading settings');
          this.isLoading.set(false);
        },
      });
  }

  loadTemplates(): void {
    this.settingsService
      .getSystemTemplates()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.templates.set(response.data);
        },
        error: (error) => {
          console.error('Error loading templates:', error);
          this.toastService.error('Error loading templates');
        },
      });
  }

  onSectionChange(section: keyof StoreSettings, newSettings: any): void {
    this.settings.update((s) => ({ ...s, [section]: newSettings }));
    this.hasUnsavedChanges.set(true);
    this.lastSaved.set(null);
  }

  /** Aquí se apagó el método predeterminado: hay que decírselo al servidor. */
  private forgotDispatchMethod = false;

  /** Apagar el método predeterminado también lo olvida, igual que en Industria → Despachos. */
  onDispatchChange(dispatch: DispatchSettings): void {
    const chosen = this.settings().dispatch?.default_method ?? 'ask';
    const forgotten = chosen !== 'ask' && !enabledDispatchMethods(dispatch).includes(chosen);
    if (forgotten) this.forgotDispatchMethod = true;
    this.onSectionChange('dispatch', { ...dispatch, ...(forgotten && { default_method: 'ask' }) });
  }

  /**
   * Autoguardado de una sola sección (Hotelería, U17): PATCH sólo de ese
   * bloque. El toast «Ajustes guardados» lo da `updateStoreSettingsSuccess$`
   * en cada guardado de ajustes. No toca `hasUnsavedChanges`: lo pendiente de
   * las otras pestañas sigue esperando a «Guardar Cambios».
   *
   * Si el servidor rechaza el bloque, la sección vuelve a lo último que el
   * servidor confirmó: el siguiente autoguardado parte de `settings()`, y un
   * valor rechazado que se quedara ahí haría fallar todos los que siguen.
   *
   * `sent`: lo que viaja, si debe ser menos que lo que se muestra. `onSaved`
   * recibe los ajustes como quedaron en el servidor.
   */
  saveSectionNow(
    section: keyof StoreSettings,
    value: StoreSettings[keyof StoreSettings],
    sent: object | undefined = value as object | undefined,
    onSaved?: (saved: StoreSettings) => void,
  ): void {
    if (!this.confirmedSections.has(section)) {
      this.confirmedSections.set(section, this.settings()[section]);
    }
    this.settings.update((s) => ({ ...s, [section]: value }));
    this.settingsService
      .saveSettingsNow({ [section]: sent } as Partial<StoreSettings>)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.confirmedSections.set(section, value);
          if (response?.data) onSaved?.(response.data);
        },
        error: (error) => {
          const confirmed = this.confirmedSections.get(section);
          this.settings.update((s) => ({ ...s, [section]: confirmed }));
          this.toastService.error(parseApiError(error).userMessage);
        },
      });
  }

  /** How many flows of an audience hold unsaved drafts (0 when it leaves). */
  setFlowDraftCount(audience: string, count: number): void {
    this.flowDraftCounts.update((counts) =>
      (counts[audience] ?? 0) === count ? counts : { ...counts, [audience]: count },
    );
  }

  /**
   * Leaving Notificaciones with unsaved flow drafts: asks first. `true` lets
   * the navigation go on (no drafts, or the person chose to discard them).
   */
  async confirmDiscardFlowDrafts(): Promise<boolean> {
    const count = this.flowDraftCount();
    if (count === 0) return true;
    const discard = await this.dialogService.confirm({
      title: 'Avisos sin guardar',
      message:
        count === 1
          ? 'Un aviso tiene cambios sin guardar (destinatarios, parámetros o variables de WhatsApp). Si sales ahora, se pierden.'
          : `${count} avisos tienen cambios sin guardar (destinatarios, parámetros o variables de WhatsApp). Si sales ahora, se pierden.`,
      confirmText: 'Salir sin guardar',
      cancelText: 'Seguir editando',
      confirmVariant: 'danger',
    }, UNSAVED_CHANGES_DIALOG);
    // The count is not reset here: another guard may still cancel the
    // navigation, and the next attempt must ask again. The flows screen sets
    // it to 0 when it is destroyed.
    return discard;
  }

  /** A flows list (by audience) became stale or was read again. */
  setFlowsStale(audience: string, stale: boolean): void {
    this.staleFlowAudiences.update((set) => {
      if (set.has(audience) === stale) return set;
      const next = new Set(set);
      if (stale) next.add(audience);
      else next.delete(audience);
      return next;
    });
  }

  /**
   * QUI-1196 · Un aviso de Notificaciones guardó por su cuenta un ajuste
   * (`<sección>.<campo>`, p. ej. `notifications.ap_due_soon_days`). Se copia
   * en la sección local sin marcarla pendiente: así «Guardar Cambios», que
   * reenvía la sección entera, no lo devuelve a su valor anterior. Lo que
   * la persona tenga sin guardar en el resto de la sección se conserva.
   */
  syncPersistedSetting(path: string, value: unknown): void {
    const target = persistedSettingPath(path);
    if (!target) return;
    const key = target.section as keyof StoreSettings;
    this.settings.update((s) => withPersistedSetting(s, target.section, target.field, value));
    if (this.confirmedSections.has(key)) {
      const confirmed = { section: this.confirmedSections.get(key) ?? {} };
      this.confirmedSections.set(key, withPersistedSetting(confirmed, 'section', target.field, value).section);
    }
  }

  /** Último valor de cada sección autoguardada que el servidor aceptó. */
  private readonly confirmedSections = new Map<keyof StoreSettings, unknown>();

  /**
   * La sección Recibos edita `pos.auto_print_receipt`, que pertenece al bloque
   * POS. Se enruta aquí en vez de copiar la bandera dentro de `receipts` para
   * que el ajuste conserve un único hogar.
   */
  onPosAutoPrintChange(value: boolean): void {
    this.onSectionChange('pos', {
      ...(this.settings().pos ?? {}),
      auto_print_receipt: value,
    });
  }

  /**
   * `receipts` lo editan dos formularios hermanos —la sección Recibos y la
   * sección Impresión—, así que se MEZCLA en vez de reemplazarse. Reemplazarlo
   * (lo que hace `onSectionChange`) significaba que el formulario que emitía
   * último borraba las claves del otro, y `printing` desaparecía en silencio en
   * el siguiente toggle de recibos.
   */
  onReceiptsChange(value: Partial<ReceiptsSettings>): void {
    this.onSectionChange('receipts', {
      ...(this.settings().receipts ?? {}),
      ...value,
    });
  }

  /**
   * Persiste el bloque completo por documento y espeja los dos documentos que
   * todavía tienen claves planas deprecadas.
   *
   * El espejo no es redundancia por gusto: `pos_ticket_format` /
   * `pos_ticket_copies` los lee el servicio de tiquete del POS y el flujo de
   * impresión masiva, e `invoice_format` el constructor de PDF de factura del
   * backend. Escribirlas junto a `printing` hace que esta pantalla surta efecto
   * para esos consumidores de inmediato, en vez de sólo después de que cada uno
   * migre su ruta de lectura.
   */
  onPrintingChange(printing: PrintingSettings): void {
    const posTicket = printing.pos_ticket;
    const invoice = printing.invoice;

    this.onReceiptsChange({
      printing,
      ...(posTicket
        ? {
            pos_ticket_format: posTicket.format,
            pos_ticket_copies: posTicket.copies,
          }
        : {}),
      ...(invoice
        ? { invoice_format: invoice.format, invoice_copies: invoice.copies }
        : {}),
    });
  }

  onPendingAppLogo(event: { file: File; preview: string } | null): void {
    this.pendingAppLogo.set(event);
    this.hasUnsavedChanges.set(true);
  }

  onPendingAppFavicon(event: { file: File; preview: string } | null): void {
    this.pendingAppFavicon.set(event);
    this.hasUnsavedChanges.set(true);
  }

  /** Lo emite `GeneralSettingsForm` cada vez que cambia su sub-grupo `services`. */
  setServicesValue(value: any): void {
    if (!value) return;
    this.servicesValue.set(value);
  }

  /** Lo emite `GeneralSettingsForm` cada vez que cambia su estado de validez. */
  setGeneralFormValidity(valid: boolean): void {
    this.generalFormValid.set(valid);
  }

  /**
   * QUI-1003 — estado del slug publicado por el formulario General. `valid`
   * mientras el formulario no lo publique (no hay nada que objetar).
   */
  readonly generalSlugStatus = signal<StoreSlugStatus>('valid');

  /** QUI-1003 r2 — slug que la tienda tiene guardado (última lectura). */
  readonly persistedSlug = signal<string | null>(null);

  setGeneralSlugStatus(status: StoreSlugStatus): void {
    this.generalSlugStatus.set(status);
  }

  /**
   * QUI-1149 — incremented when the owner cancels the slug-change
   * confirmation: `GeneralSettingsForm` puts the field back to the saved slug.
   */
  readonly slugResetRequest = signal(0);

  async saveAllSettings(): Promise<void> {
    const flowBlocker = pageSaveBlocker(this.flowsStale(), this.flowSavesInFlight());
    if (flowBlocker) {
      // Nothing is lost: the page keeps its unsaved changes.
      this.toastService.error(flowBlocker);
      return;
    }
    this.isSaving.set(true);

    // Validación del GeneralSettingsForm (que embebe el sub-formulario de
    // servicios) antes de cualquier guardado. Si el usuario habilitó "¿Ofrece
    // servicio a domicilio?" y dejó vacíos los campos obligatorios de
    // dirección, el formulario es inválido y el toast dice el motivo concreto.
    //
    // `null` = el formulario nunca se montó y su validez es desconocida: se
    // saltea la validación, igual que cuando el `viewChild` del padre devolvía
    // `undefined`. `false` = está inválido de verdad, así que hay que llevar al
    // usuario a la pestaña donde vive el error y pintarlo.
    // QUI-1003 r2 — un slug cambiado se guarda sólo si se verificó y pasó.
    if (this.generalSlugStatus() === 'pending') {
      this.toastService.error(
        'Espera a que termine la verificación del slug antes de guardar.',
      );
      this.isSaving.set(false);
      return;
    }

    if (this.generalFormValid() === false) {
      this.focusBusinessTabRequest.update((n) => n + 1);
      this.markTouchedRequest.update((n) => n + 1);
      this.toastService.error(
        this.generalSlugStatus() === 'valid'
          ? 'Ingrese la dirección en el apartado de Servicio'
          : 'Revisa el slug: debe estar disponible y usar solo minúsculas, números y guiones (ej. tienda-central).',
      );
      this.isSaving.set(false);
      return;
    }

    // QUI-1149 — a verified slug change is confirmed with its impact first.
    // «Cancelar» keeps the saved slug and leaves the rest of the draft pending.
    const slugChange = detectStoreSlugChange(
      this.settings().general?.slug,
      this.persistedSlug(),
    );
    if (slugChange) {
      this.isSaving.set(false);
      const accepted = await confirmStoreSlugChange(
        this.dialogService,
        slugChange,
      );
      if (!accepted) {
        this.settings.update((s) => ({
          ...s,
          general: { ...s.general, slug: slugChange.from },
        }));
        this.generalSlugStatus.set('valid');
        this.slugResetRequest.update((n) => n + 1);
        return;
      }
      this.isSaving.set(true);
    }

    if ((this.settings() as any).shipping) {
      this.settings.update((s) => {
        const { shipping, ...rest } = s as any;
        return rest as StoreSettings;
      });
    }

    try {
      const uploads: Promise<void>[] = [];

      const pendingLogo = this.pendingAppLogo();
      if (pendingLogo) {
        const logoFile = pendingLogo.file;
        uploads.push(
          firstValueFrom(this.settingsService.uploadStoreLogo(logoFile)).then(
            (result) => {
              this.settings.update((s) => ({
                ...s,
                app: { ...s.app, logo_url: result.key },
                general: { ...s.general, logo_url: result.key },
              }));
              this.pendingAppLogo.set(null);
            },
          ),
        );
      } else if (this.settings().app?.logo_url == null) {
        // QUI-289 — el logo de la app y el de la tienda son el mismo dato en dos
        // lugares: `settings.branding.logo_url` y `stores.logo_url`. Al subir se
        // espejan ambos (ver arriba), así que al borrar hay que espejar el null
        // también. Si `general` conservara la URL firmada anterior, el bloque
        // `general` del backend reescribiría `stores.logo_url` con la clave
        // vieja y desharía el borrado dentro de la misma petición.
        this.settings.update((s) => ({
          ...s,
          general: { ...s.general, logo_url: null },
        }));
      }

      const pendingFavicon = this.pendingAppFavicon();
      if (pendingFavicon) {
        const faviconFile = pendingFavicon.file;
        uploads.push(
          firstValueFrom(
            this.settingsService.uploadStoreFavicon(faviconFile),
          ).then((result) => {
            this.settings.update((s) => ({
              ...s,
              app: { ...s.app, favicon_url: result.key },
            }));
            this.pendingAppFavicon.set(null);
          }),
        );
      }

      if (uploads.length > 0) {
        await Promise.all(uploads);
      }

      const knownSections: (keyof StoreSettings)[] = [
        'general',
        'inventory',
        'checkout',
        'notifications',
        'pos',
        'receipts',
        'app',
        'operations',
        'dispatch',
        'carrier',
        'restaurant',
        'membership',
        'hospitality',
        'panel_ui',
        'reservations',
        'promotions',
        'scheduled_orders',
        'product_options',
        'credit_reminders',
        'home_panel',
      ];
      const currentSettings = this.settings();
      const sanitizedSettings = knownSections.reduce((acc, key) => {
        if (currentSettings[key] !== undefined) {
          (acc as any)[key] = currentSettings[key];
        }
        return acc;
      }, {} as Partial<StoreSettings>);

      // El sub-formulario 'services' vive fuera de las secciones de primer
      // nivel (es un sub-form renderizado como su propia tarjeta). El valor sale
      // del store —sembrado del backend y refrescado por el formulario cuando
      // está montado— y se persiste como `store_settings.settings.services.*`.
      const servicesValue = this.servicesValue();
      if (servicesValue) {
        (sanitizedSettings as any).services = servicesValue;
      }

      // QUI-1003 r2 — el slug sin cambios no se envía (ni se valida): un slug
      // viejo fuera de formato no debe bloquear el resto de General.
      const general = sanitizedSettings.general;
      if (
        general &&
        'slug' in general &&
        isUnchangedStoreSlug(general.slug, this.persistedSlug())
      ) {
        const withoutSlug = { ...general };
        delete withoutSlug.slug;
        sanitizedSettings.general = withoutSlug;
      }

      // QUI-1272 — la voz del KDS se enciende desde la configuración del KDS.
      // Enviar aquí el valor leído al abrir la página la revertiría en silencio;
      // sin la clave, el backend conserva el valor guardado.
      if (sanitizedSettings.restaurant) {
        const restaurant = { ...sanitizedSettings.restaurant };
        delete restaurant.kds_voice_enabled;
        delete restaurant.kds_delivery_mode;
        delete restaurant.paper_delivery_mode;
        delete restaurant.kds_confirm_status_change;
        delete restaurant.kds_deliverable_types;
        sanitizedSettings.restaurant = restaurant;
      }

      // Igual con lo que se elige en Industria → Despachos: aquí solo viaja el
      // método predeterminado cuando esta página lo apagó.
      if (sanitizedSettings.dispatch) {
        const dispatch = { ...sanitizedSettings.dispatch };
        delete dispatch.deliver_dishes_on_dispatch;
        delete dispatch.ticket_print;
        if (!this.forgotDispatchMethod) delete dispatch.default_method;
        sanitizedSettings.dispatch = dispatch;
      }

      // QUI-1441 — igual con el RNT: también se edita en Datos fiscales, y su
      // campo en Hotelería ya se guarda solo.
      if (sanitizedSettings.hospitality) {
        const hospitality: Partial<HospitalitySettings> = { ...sanitizedSettings.hospitality };
        delete hospitality.rnt_number;
        sanitizedSettings.hospitality = hospitality as HospitalitySettings;
      }

      // Guardar todo. Tras el éxito, re-leer los settings del backend para que
      // la señal `settings` refleje el estado canónico — incluidos los defaults
      // que el backend pueda aplicar a campos que el frontend no envió. Sin esa
      // re-lectura, salir y volver re-montaría el GeneralSettingsForm con el
      // valor en memoria, que puede estar rancio si el backend normalizó algo.
      this.settingsService
        .saveSettingsNow(sanitizedSettings)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.isSaving.set(false);
            this.hasUnsavedChanges.set(false);
            this.lastSaved.set(new Date());
            // CRÍTICO: forceRefresh: true para saltear la cache de 60s de
            // settings. Sin esto, loadSettings() devuelve la respuesta rancia
            // previa al guardado (que no trae `services`), y el formulario se
            // re-monta con los campos de dirección vacíos aunque el guardado
            // haya persistido correctamente.
            this.loadSettings({ forceRefresh: true });
          },
          error: (error) => {
            this.isSaving.set(false);

            // QUI-560 — antes se mostraba un literal en inglés y se descartaba
            // `error_code`, así que un rechazo del guard de transición llegaba al
            // usuario como "Error saving settings" y sin decirle qué hacer.
            const parsed = parseApiError(error);
            console.error(
              `Error saving settings [${parsed.errorCode ?? 'sin código'}]:`,
              parsed.devMessage ?? error,
            );
            this.toastService.error(parsed.userMessage);

            // El estado local quedó con el valor rechazado; sin resincronizar, la
            // UI mostraría un settings que la DB nunca aceptó.
            this.loadSettings();
          },
        });
    } catch (error) {
      this.isSaving.set(false);
      console.error('Error uploading files:', error);
      this.toastService.error('Error al subir archivos');
    }
  }

  resetToDefaults(): void {
    if (
      confirm(
        '¿Estás seguro de restablecer todas las configuraciones a valores por defecto?',
      )
    ) {
      this.settingsService
        .resetToDefault()
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => this.loadSettings(),
          error: (error) => {
            console.error('Error resetting settings:', error);
            this.toastService.error('Error resetting settings');
          },
        });
    }
  }

  openTemplates(): void {
    this.showTemplates.set(true);
    this.loadTemplates();
  }

  applyTemplate(templateName: string): void {
    if (
      confirm(
        `¿Aplicar la plantilla "${templateName}"? Esto reemplazará toda la configuración actual.`,
      )
    ) {
      this.settingsService
        .applyTemplate(templateName)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (response) => {
            this.settings.set(response.data);
            this.showTemplates.set(false);
            this.toastService.success('Plantilla aplicada correctamente');
          },
          error: (error) => {
            console.error('Error applying template:', error);
            this.toastService.error('Error aplicando plantilla');
          },
        });
    }
  }

  // ─── Internos ───────────────────────────────────────────

  private resolveStoreAppUrl(): void {
    const hostname = this.authFacade.userDomainHostname();
    const slug = this.authFacade.userOrganizationSlug();
    if (hostname) {
      this.storeAppUrl.set(`${window.location.protocol}//${hostname}`);
    } else if (slug) {
      this.storeAppUrl.set('/' + slug);
    }
  }

  private loadEmissionStatus(): void {
    this.invoicingService
      .getDianEmissionStatus()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.emissionStatus.set(response?.data ?? null),
        // Caer a `receipts` en error/403 es la dirección segura: mostrar
        // controles de recibo a una tienda que ya factura es una molestia
        // cosmética, mientras esconderlos a una tienda que todavía los necesita
        // la deja sin poder documentar sus ventas.
        error: () => this.emissionStatus.set(null),
      });
  }

  private formatLastSaved(): string {
    const lastSaved = this.lastSaved();
    if (!lastSaved) return '';
    const date = new Date(lastSaved);
    return date.toLocaleTimeString('es-ES', panelHour({
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }));
  }
}
