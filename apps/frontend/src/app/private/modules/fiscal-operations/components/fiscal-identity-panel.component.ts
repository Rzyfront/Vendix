import {
  Component,
  DestroyRef,
  computed,
  inject,
  model,
  signal,
  viewChild,
} from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
} from '../../../../shared/components/index';
import {
  LegalDataFormComponent,
  LegalDataValue,
  NitType,
  PersonType,
  TaxRegime,
} from '../../../../shared/components/forms/legal-data-form/legal-data-form.component';
import type { SameNitContext } from '../../../../shared/components/same-nit-notice/same-nit.model';
import { RutScannerModalComponent } from '../../../../shared/components/fiscal-activation-wizard/components/rut-scanner-modal.component';
import { FiscalCalendarChangeDialogComponent } from './fiscal-calendar-change-dialog.component';
import { StoreRntCardComponent } from './store-rnt-card.component';
import {
  RutScanResult,
  RutScannerScope,
} from '../../../../shared/components/fiscal-activation-wizard/interfaces/rut-scan-result.interface';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { extractSettingsWarnings } from '../../../../shared/utils/settings-warnings.util';
import {
  ApiResponse,
  FiscalApiScope,
  FiscalCalendarChangePreview,
  FiscalCalendarSummary,
  FiscalDataEnvelope,
  FiscalDataResponse,
  FiscalDataSettings,
  FiscalResponsibilitiesCatalog,
} from '../interfaces/fiscal-operations.interface';
import { FiscalOperationsService } from '../services/fiscal-operations.service';
import { FiscalOperationsHeaderActionsService } from '../services/fiscal-operations-header-actions.service';
import { normalizeFiscalResponsibilityCode } from '../../../../shared/constants/fiscal-responsibilities.constants';

const VALID_TAX_REGIMES: TaxRegime[] = [
  'COMUN',
  'SIMPLIFICADO',
  'GRAN_CONTRIBUYENTE',
];

const VALID_NIT_TYPES: NitType[] = [
  'NIT',
  'CC',
  'CE',
  'TI',
  'PP',
  'NIT_EXTRANJERIA',
];

const NIT_TYPE_LABELS: Record<string, string> = {
  NIT: 'NIT',
  CC: 'C.C.',
  CE: 'C.E.',
  TI: 'T.I.',
  PP: 'Pasaporte',
  NIT_EXTRANJERIA: 'NIT extranjería',
};

const PERSON_TYPE_LABELS: Record<PersonType, string> = {
  NATURAL: 'Persona natural',
  JURIDICA: 'Persona jurídica',
};

const TAX_REGIME_LABELS: Record<TaxRegime, string> = {
  COMUN: 'Régimen común',
  SIMPLIFICADO: 'Régimen simplificado',
  GRAN_CONTRIBUYENTE: 'Gran contribuyente',
};

/**
 * Tab "Identidad" del Centro Fiscal — editor post-wizard de la identidad
 * fiscal. El wizard detecta responsabilidades con IA al activar; este panel
 * permite reconfigurarlas después: datos legales editables, toggles por
 * responsabilidad DIAN (casilla 53 del RUT) con descripciones amigables,
 * periodicidad de IVA, ubicación DIAN (municipio DANE + CIIU) y re-escaneo
 * de RUT con IA.
 *
 * Los cambios se guardan con PATCH-merge sobre `settings.fiscal_data`
 * (mismo endpoint del wizard) y solo afectan la generación de obligaciones
 * de períodos futuros.
 *
 * Layout (fiscal-ux-panel S6): summary card (name, document, chips and what
 * is missing), the form split in titled sections, and a sticky save bar with
 * «Descartar». After saving, the panel re-reads `fiscal_data` from the server
 * so the screen shows exactly what the next visit loads. Same component for
 * the store and the organization fiscal scope (scope from the route data).
 */
@Component({
  selector: 'app-fiscal-identity-panel',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    IconComponent,
    LegalDataFormComponent,
    RutScannerModalComponent,
    FiscalCalendarChangeDialogComponent,
    StoreRntCardComponent,
  ],
  template: `
    <section class="space-y-4 pb-2" data-testid="fiscal-identity">
      @if (loading()) {
        <!-- Skeleton: summary + one section per block of the form -->
        <span class="sr-only" role="status">Cargando la identidad fiscal…</span>
        <div class="space-y-4 animate-pulse" aria-hidden="true" data-testid="fiscal-identity-loading">
          <div class="h-24 rounded-xl bg-[var(--color-surface-secondary)]"></div>
          @for (i of [1, 2, 3]; track i) {
            <div class="space-y-3 rounded-xl border border-border p-4">
              <div class="h-4 w-40 rounded bg-[var(--color-surface-secondary)]"></div>
              <div class="grid gap-3 md:grid-cols-2">
                <div class="h-10 rounded-lg bg-[var(--color-surface-secondary)]"></div>
                <div class="h-10 rounded-lg bg-[var(--color-surface-secondary)]"></div>
              </div>
            </div>
          }
        </div>
      } @else if (loadError()) {
        <app-card>
          <div class="flex flex-col items-center gap-3 py-10 text-center" data-testid="fiscal-identity-error">
            <app-icon name="alert-triangle" [size]="32" class="text-error"></app-icon>
            <p class="text-sm font-medium text-text-primary">
              No pudimos cargar tu identidad fiscal
            </p>
            <p class="max-w-md text-xs text-text-secondary">{{ loadError() }}</p>
            <app-button variant="outline" size="sm" (clicked)="load()">
              <app-icon name="refresh-cw" [size]="14" slot="icon"></app-icon>
              Reintentar
            </app-button>
          </div>
        </app-card>
      } @else {
        <!-- ================= Resumen ================= -->
        <app-card [responsive]="true" data-testid="fiscal-identity-summary">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-start">
            <div class="flex min-w-0 flex-1 items-start gap-3">
              <span
                class="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[var(--color-primary-light)] text-[var(--color-primary)]"
              >
                <app-icon name="building-2" [size]="20"></app-icon>
              </span>
              <div class="min-w-0">
                <h2 class="truncate text-base font-semibold text-text-primary" data-testid="fiscal-identity-name">
                  {{ summaryName() }}
                </h2>
                <p class="mt-0.5 text-xs text-text-secondary" data-testid="fiscal-identity-doc">
                  {{ summaryDocument() }}
                </p>
                <div class="mt-2 flex flex-wrap gap-1.5">
                  @for (chip of summaryChips(); track chip) {
                    <span
                      class="rounded-full border border-border bg-[var(--color-surface-secondary)] px-2 py-0.5 text-[11px] text-text-secondary"
                    >
                      {{ chip }}
                    </span>
                  }
                </div>
              </div>
            </div>
            <app-button
              variant="outline"
              size="sm"
              [disabled]="saving()"
              (clicked)="openScanner()"
            >
              <app-icon name="sparkles" [size]="14" slot="icon"></app-icon>
              {{ isEmpty() ? 'Escanear RUT' : 'Volver a escanear RUT' }}
            </app-button>
          </div>

          @if (problems().length) {
            <div
              class="mt-3 flex items-start gap-2 rounded-lg border border-warning bg-warning-light px-3 py-2 text-xs text-text-primary"
              data-testid="fiscal-identity-problems"
            >
              <app-icon name="alert-circle" [size]="16" class="mt-px shrink-0 text-warning"></app-icon>
              <span>Para guardar falta: {{ problems().join(', ') }}.</span>
            </div>
          } @else if (!isEmpty()) {
            <div
              class="mt-3 flex items-center gap-2 rounded-lg bg-success-light px-3 py-2 text-xs text-text-primary"
              data-testid="fiscal-identity-complete"
            >
              <app-icon name="check-circle" [size]="16" class="shrink-0 text-success"></app-icon>
              Identidad fiscal completa.
            </div>
          }
        </app-card>

        @if (isEmpty()) {
          <!-- Estado vacío: nada guardado todavía -->
          <app-alert-banner variant="info" icon="info">
            <span data-testid="fiscal-identity-empty">
              Aún no has registrado tu identidad fiscal. Escanea tu RUT para
              llenarla en segundos o complétala a mano.
            </span>
          </app-alert-banner>
        } @else {
          <app-alert-banner variant="info" icon="info">
            Los cambios afectan las obligaciones de períodos futuros; las ya
            generadas no se modifican.
          </app-alert-banner>
        }

        @if (apiScope === 'store') {
          <app-store-rnt-card></app-store-rnt-card>
        }

        <!-- ================= Formulario por secciones ================= -->
        <app-card [responsive]="true">
          <!--
            showResponsibilities DEBE ir en true: el selector de periodicidad
            de IVA vive dentro del fieldset de responsabilidades (fila O-48).
            Sin él, la periodicidad no se podía escribir y el PATCH fallaba.
            OJO: sin acentos graves dentro de este template literal.
          -->
          <app-legal-data-form
            #legalForm
            [initialValue]="formSeed()"
            [catalog]="catalog()"
            [disabled]="saving()"
            [sectioned]="true"
            [savedCiiu]="savedCiiu()"
            [showResponsibilities]="true"
            [requireMunicipalityCode]="true"
            [sameNitContext]="sameNitContext"
            [showVatPeriodicity]="true"
            [showLocationHelpers]="true"
            (validityChange)="onValidityChange($event)"
            (valueChange)="onLegalValueChange($event)"
          ></app-legal-data-form>
        </app-card>

        <!-- ================= Barra de guardado ================= -->
        <div
          class="sticky bottom-0 z-10 -mx-1 flex flex-col gap-2 rounded-xl border border-border bg-[var(--color-surface)] px-3 py-2.5 shadow-[0_-2px_8px_rgba(0,0,0,0.06)] sm:flex-row sm:items-center"
          data-testid="fiscal-identity-savebar"
        >
          <span
            class="flex min-w-0 flex-1 items-center gap-1.5 text-xs"
            aria-live="polite"
            data-testid="fiscal-identity-save-state"
          >
            @if (saving() || rntSaving()) {
              <app-icon name="loader-2" [size]="14" class="animate-spin text-text-secondary"></app-icon>
              <span class="text-text-secondary">Guardando…</span>
            } @else if (hasEdits() || rntPending()) {
              <span class="h-2 w-2 shrink-0 rounded-full bg-warning"></span>
              <span class="text-text-primary">Tienes cambios sin guardar</span>
            } @else if (ciiuUnificationPending()) {
              <span class="h-2 w-2 shrink-0 rounded-full bg-warning"></span>
              <span class="text-text-primary">Guarda para unificar el CIIU</span>
            } @else {
              <app-icon name="check-circle" [size]="14" class="text-success"></app-icon>
              <span class="text-text-secondary">Todo está guardado</span>
            }
          </span>
          <div class="flex gap-2">
            <app-button
              class="flex-1 sm:flex-none"
              variant="outline"
              size="sm"
              [disabled]="!(hasEdits() || rntPending()) || saving() || rntSaving()"
              (clicked)="discardAll()"
            >
              Descartar
            </app-button>
            <app-button
              class="flex-1 sm:flex-none"
              variant="primary"
              size="sm"
              [disabled]="!(dirty() || rntPending()) || saving() || rntSaving()"
              [loading]="saving() || rntSaving()"
              (clicked)="saveAll()"
            >
              Guardar cambios
            </app-button>
          </div>
        </div>
      }
    </section>

    <app-rut-scanner-modal
      [isOpen]="scannerOpen()"
      [scope]="scannerScope"
      (isOpenChange)="scannerOpen.set($event)"
      (confirmed)="onScanConfirmed($event)"
    ></app-rut-scanner-modal>

    <!-- Cambio de periodicidad de IVA (F3): reemplazar o conservar lo anterior. -->
    <app-fiscal-calendar-change-dialog
      [(isOpen)]="calendarDialogOpen"
      [preview]="calendarPreview()"
      (decision)="onCalendarDecision($event)"
    ></app-fiscal-calendar-change-dialog>
  `,
})
export class FiscalIdentityPanelComponent {
  private readonly route = inject(ActivatedRoute);
  private readonly service = inject(FiscalOperationsService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly headerActions = inject(FiscalOperationsHeaderActionsService);

  /** Scope del API resuelto desde la data de la ruta (igual que el resto del módulo). */
  protected readonly apiScope: FiscalApiScope = this.resolveScope();

  /** El scanner usa el mismo namespace de tenant que el resto del módulo. */
  readonly scannerScope: RutScannerScope = this.apiScope;
  /** QUI-1451: en el panel de la organización esta identidad es la suya. */
  readonly sameNitContext: SameNitContext | null =
    this.apiScope === 'store' ? { scope: 'store' } : null;

  // ── Estado de carga / guardado ────────────────────────────
  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);
  readonly saving = signal(false);

  // ── Datos ─────────────────────────────────────────────────
  /** Seed del formulario de datos legales (re-seed en carga y al escanear RUT). */
  readonly formSeed = signal<Partial<LegalDataValue> | null>(null);
  readonly legalValid = signal(false);
  /** Last value emitted by the form (drives the summary card). */
  readonly current = signal<LegalDataValue | null>(null);
  /** Seed of what is saved on the server (Descartar goes back to it). */
  private savedSeed: Partial<LegalDataValue> = {};
  /**
   * CIIU pair stored on the server: the CIIU conflict follows it, so a RUT
   * scan that unifies the field does not hide a conflict that is not saved yet.
   */
  readonly savedCiiu = signal<Pick<LegalDataValue, 'ciiu' | 'ciiu_code'> | null>(null);
  /** Nothing saved yet: shows the empty state and «Escanear RUT». */
  readonly isEmpty = signal(false);
  /** Missing/invalid fields, named (same text the save toast uses). */
  readonly problems = signal<string[]>([]);

  readonly summaryName = computed(
    () => this.current()?.legal_name?.trim() || 'Sin razón social',
  );
  readonly summaryDocument = computed(() => {
    const v = this.current();
    if (!v?.nit) return 'Documento sin registrar';
    const type = NIT_TYPE_LABELS[v.nit_type] ?? v.nit_type ?? '';
    return v.nit_dv ? `${type} ${v.nit}-${v.nit_dv}` : `${type} ${v.nit}`;
  });
  readonly summaryChips = computed(() => {
    const v = this.current();
    if (!v) return [];
    const chips: string[] = [];
    const person = PERSON_TYPE_LABELS[v.person_type];
    if (person) chips.push(person);
    const regime = TAX_REGIME_LABELS[v.tax_regime];
    if (regime) chips.push(regime);
    const count = v.tax_responsibilities?.length ?? 0;
    chips.push(count === 1 ? '1 responsabilidad' : `${count} responsabilidades`);
    if (v.city) chips.push(v.city);
    return chips;
  });

  /** The form only exists once loaded (it is not rendered while loading). */
  private readonly legalForm = viewChild<LegalDataFormComponent>('legalForm');

  /** QUI-1441: el RNT se guarda aparte, pero la barra también responde por él. */
  private readonly rntCard = viewChild(StoreRntCardComponent);
  readonly rntPending = computed(() => !!this.rntCard()?.dirty());
  readonly rntSaving = computed(() => !!this.rntCard()?.saving());

  // ── Dirty tracking ────────────────────────────────────────
  /**
   * El formulario legal no es signal-friendly hacia afuera, así que el panel
   * serializa cada `valueChange` y lo compara contra el snapshot tomado al
   * hidratar (`awaitingBaseline`). El primer emit tras un seed inicial fija
   * la línea base; los siguientes marcan dirty. Responsabilidades,
   * periodicidad de IVA y ubicación DIAN viven dentro del mismo form value,
   * así que un solo JSON cubre toda la identidad.
   */
  private awaitingBaseline = false;
  private readonly legalJson = signal('');
  private readonly baselineLegalJson = signal('');

  /** Edits made on screen since the last load: what «Descartar» undoes. */
  readonly hasEdits = computed(
    () => this.legalJson() !== this.baselineLegalJson(),
  );

  /**
   * A saved RUT `ciiu` that differs from the ICA `ciiu_code` is shown unified
   * (one field). It is not an edit, so «Descartar» cannot undo it, but saving
   * it is a change the person has to confirm: it stays pending until the next
   * save writes the same code in both.
   */
  readonly ciiuUnificationPending = computed(
    () => !!this.legalForm()?.ciiuConflict(),
  );

  /** Something to save: edits or the pending CIIU unification. */
  readonly dirty = computed(
    () => this.hasEdits() || this.ciiuUnificationPending(),
  );

  // ── Re-escaneo de RUT ─────────────────────────────────────
  readonly scannerOpen = signal(false);

  /**
   * Catálogo de responsabilidades fiscales (casilla 53 del RUT) obtenido del backend.
   * Si es null o falla la red, el formulario LegalDataFormComponent usa su lista de respaldo.
   */
  readonly catalog = signal<FiscalResponsibilitiesCatalog | null>(null);

  // ── Cambio de periodicidad de IVA (F3) ────────────────────
  /**
   * Periodicidad guardada al cargar la página. Si el formulario la cambia, el
   * guardado pregunta antes si reemplazar o conservar los avisos del
   * calendario anterior. Sin periodicidad previa no hay nada que preguntar.
   */
  private currentPeriodicity = '';
  readonly calendarPreview = signal<FiscalCalendarChangePreview | null>(null);
  readonly calendarDialogOpen = model(false);
  private pendingCalendarPayload: Record<string, unknown> | null = null;

  constructor() {
    // El botón "Actualizar" del sticky-header del shell delega vía bus;
    // en este tab refresca identidad.
    this.headerActions.register('refresh', () => this.load());
    this.destroyRef.onDestroy(() => this.headerActions.unregister('refresh'));

    this.load();
  }

  // ── Carga ─────────────────────────────────────────────────
  load(): void {
    this.loading.set(true);
    this.loadError.set(null);

    this.service
      .getResponsibilitiesCatalog(this.apiScope)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (res?.data) this.catalog.set(res.data);
        },
        error: () => {
          // Best-effort: el formulario cae a su lista de respaldo
        },
      });

    this.service
      .getFiscalDataSettings(this.apiScope)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (fiscalData) => {
          this.hydrate(this.unwrapFiscalData(fiscalData));
          this.loading.set(false);
        },
        error: (error) => {
          this.loadError.set(parseApiError(error).userMessage);
          this.loading.set(false);
        },
      });
  }

  // ── Formulario legal ──────────────────────────────────────
  onValidityChange(valid: boolean): void {
    this.legalValid.set(valid);
    this.refreshProblems();
  }

  onLegalValueChange(value: LegalDataValue): void {
    this.current.set(value);
    this.refreshProblems();
    const json = JSON.stringify(value);
    if (this.awaitingBaseline) {
      this.baselineLegalJson.set(json);
      this.awaitingBaseline = false;
    }
    this.legalJson.set(json);
  }

  /** Descartar: vuelve exactamente a lo guardado en el servidor. */
  discard(): void {
    // The seed only carries saved fields: clear first so a field typed after
    // loading (and never saved) does not survive the discard.
    this.legalForm()?.form.reset(undefined, { emitEvent: false });
    this.awaitingBaseline = true;
    this.formSeed.set({ ...this.savedSeed });
  }

  private refreshProblems(): void {
    const form = this.legalForm();
    this.problems.set(form && !this.legalValid() ? form.describeProblems() : []);
  }

  // ── Scanner de RUT ────────────────────────────────────────
  openScanner(): void {
    this.scannerOpen.set(true);
  }

  /**
   * Vuelca los datos extraídos por la IA sobre el formulario (merge sobre el
   * valor actual: un campo vacío del scan nunca pisa lo ya escrito). No
   * guarda nada: el usuario revisa y confirma con "Guardar cambios".
   *
   * `tax_responsibilities` que vengan del scanner se cuelan en el mismo
   * `formSeed` para que el `<app-legal-data-form>` los pinte en su fieldset
   * interno (la sección vive en el form desde la deduplicación).
   */
  onScanConfirmed(result: RutScanResult): void {
    const form = this.legalForm();
    if (!form) return;
    const current = form.getValue();
    const scanned: Partial<LegalDataValue> = {
      nit: result.nit,
      nit_dv: result.nit_dv,
      nit_type: result.nit_type,
      legal_name: result.legal_name,
      person_type: result.person_type,
      tax_regime: result.tax_regime,
      ciiu: result.ciiu,
      // Identidad fiscal edits one CIIU: the scanned one replaces both.
      ciiu_code: result.ciiu,
      fiscal_address: result.fiscal_address,
      country: result.country,
      department: result.department,
      city: result.city,
      tax_scheme: result.tax_scheme,
    };
    const merged: Partial<LegalDataValue> = {
      ...current,
      ...this.definedOnly(scanned),
    };

    if (result.tax_responsibilities?.length) {
      merged.tax_responsibilities = Array.from(
        new Set(
          result.tax_responsibilities.map((r) =>
            normalizeFiscalResponsibilityCode(r),
          ),
        ),
      );
    }

    this.formSeed.set(merged);
    this.toast.success('Datos del RUT cargados. Revisa y guarda los cambios.');
  }

  // ── Guardado ──────────────────────────────────────────────
  /** «Guardar cambios»: el RNT pendiente y, si cambiaron, los datos legales. */
  async saveAll(): Promise<void> {
    if (this.rntPending() && !(await this.rntCard()?.save())) return;
    if (this.dirty()) this.save();
  }

  /** «Descartar»: también el RNT escrito sin guardar. */
  discardAll(): void {
    this.rntCard()?.discard();
    if (this.hasEdits()) this.discard();
  }

  save(): void {
    const form = this.legalForm();
    if (!form) return;
    form.markAllTouched();
    if (!this.legalValid()) {
      // Nombrar lo que falla en vez de decir "hay campos incompletos" sobre un
      // formulario que a simple vista está lleno: el usuario no tiene forma de
      // adivinar cuál control quedó inválido.
      const problems = form.describeProblems();
      this.toast.error(
        problems.length
          ? `No se puede guardar — revisa: ${problems.join(', ')}.`
          : 'Revisa los datos legales: hay campos obligatorios incompletos.',
      );
      return;
    }

    this.saving.set(true);
    const value = form.getValue();
    // El servicio exige `Record<string, unknown>` (PATCH-merge). Copiamos
    // campo por campo en lugar de castear para no perder el tipado del
    // origen ni filtrar llaves que la firma no conoce.
    const payload: Record<string, unknown> = { ...value };

    // Cambio de periodicidad con calendario anterior vivo: preguntar antes de
    // guardar si reemplaza o conserva los recordatorios ya creados.
    const nextPeriodicity = value.vat_periodicity ?? '';
    const changed =
      !!this.currentPeriodicity &&
      !!nextPeriodicity &&
      nextPeriodicity !== this.currentPeriodicity &&
      this.apiScope !== 'platform';
    if (changed) {
      this.askCalendarChange(payload, nextPeriodicity);
      return;
    }

    this.patchFiscalData(payload, null);
  }

  /** Consulta el impacto del cambio y, si hay algo pendiente, abre el diálogo. */
  private askCalendarChange(
    payload: Record<string, unknown>,
    nextPeriodicity: string,
  ): void {
    this.service
      .getFiscalCalendarChangePreview(this.apiScope, nextPeriodicity)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const preview = response?.data ?? null;
          this.saving.set(false);
          if (
            !preview?.changed ||
            (!preview.pending_reminders && !preview.pending_obligations)
          ) {
            // Nada que reemplazar: se guarda sin decisión.
            this.patchFiscalData(payload, null);
            return;
          }
          this.pendingCalendarPayload = payload;
          this.calendarPreview.set(preview);
          this.calendarDialogOpen.set(true);
        },
        error: () => {
          // Si no se pudo consultar, se guarda sin tocar lo anterior (conservar).
          this.saving.set(false);
          this.patchFiscalData(payload, null);
        },
      });
  }

  /** Decisión del diálogo: reemplazar o conservar el calendario anterior. */
  onCalendarDecision(decision: 'replace' | 'keep'): void {
    const payload = this.pendingCalendarPayload;
    this.pendingCalendarPayload = null;
    this.calendarPreview.set(null);
    if (!payload) return;
    this.saving.set(true);
    this.patchFiscalData(payload, decision);
  }

  private patchFiscalData(
    payload: Record<string, unknown>,
    decision: 'replace' | 'keep' | null,
  ): void {
    this.saving.set(true);
    const body: Record<string, unknown> = { ...payload };
    if (decision) body['vat_calendar_change'] = decision;
    this.service
      .patchFiscalDataSettings(this.apiScope, body)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.saving.set(false);
          // Nueva línea base = lo recién guardado.
          this.baselineLegalJson.set(this.legalJson());
          this.currentPeriodicity = String(payload['vat_periodicity'] ?? '');
          this.toast.success('Identidad fiscal actualizada');
          // Re-read from the server: the screen shows what was stored, the
          // same thing the next visit will load.
          this.refreshFromServer();
          // Lo que se generó en la bitácora (F1): contarlo o explicar por qué no.
          const summary = this.unwrapCalendarSummary(response);
          if (summary?.message) this.toast.success(summary.message);
          // C7 (Parte C, T-C7e): avisos no bloqueantes del guardado (p. ej. NIT
          // cambiado con DIAN activa). Se muestran tal cual los redacta el backend.
          for (const message of extractSettingsWarnings(response)) {
            this.toast.warning(message);
          }
        },
        error: (error) => {
          this.saving.set(false);
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }

  /** El resumen del calendario viene plano (org) o dentro de `data` (tienda). */
  private unwrapCalendarSummary(
    response: FiscalDataEnvelope | null,
  ): FiscalCalendarSummary | null {
    if (!response) return null;
    const direct = (response as FiscalDataResponse).fiscal_calendar;
    if (direct) return direct;
    return (
      (response as ApiResponse<FiscalDataResponse>)?.data?.fiscal_calendar ?? null
    );
  }

  /** Silent re-read after saving (no skeleton: the form stays mounted). */
  private refreshFromServer(): void {
    this.service
      .getFiscalDataSettings(this.apiScope)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (fiscalData) => this.hydrate(this.unwrapFiscalData(fiscalData)),
        // The save already succeeded; a failed re-read keeps what is shown.
        error: () => undefined,
      });
  }

  // ── Internos ──────────────────────────────────────────────
  private resolveScope(): FiscalApiScope {
    const routeScope = this.route.pathFromRoot
      .map((route) => route.snapshot.data['fiscalApiScope'])
      .find(
        (value) =>
          value === 'store' ||
          value === 'organization' ||
          value === 'platform',
      );
    return (routeScope as FiscalApiScope | undefined) ?? 'store';
  }

  /** Normaliza el envelope: store envuelve con ResponseService, org devuelve plano. */
  private unwrapFiscalData(
    response: FiscalDataEnvelope,
  ): FiscalDataSettings | null {
    if (response && 'fiscal_data' in response) {
      return response.fiscal_data ?? null;
    }
    const wrapped = response as ApiResponse<FiscalDataResponse> | null;
    return wrapped?.data?.fiscal_data ?? null;
  }

  private hydrate(fiscal: FiscalDataSettings | null): void {
    // El próximo valueChange del form (disparado por el seed) fija la línea base.
    this.awaitingBaseline = true;
    this.currentPeriodicity = fiscal?.vat_periodicity ?? '';
    const seed = this.toLegalSeed(fiscal);
    this.savedSeed = seed;
    this.savedCiiu.set({ ciiu: seed.ciiu ?? '', ciiu_code: seed.ciiu_code ?? '' });
    this.isEmpty.set(Object.keys(seed).length === 0);
    this.formSeed.set({ ...seed });
  }

  /**
   * Seed parcial para el form legal: solo campos con valor y enums válidos,
   * para no pisar los defaults del formulario con datos corruptos/vacíos.
   * Cubre todos los campos que `LegalDataFormComponent` espera (incluye los
   * nuevos: responsabilidades, periodicidad, ubicación DIAN, retenciones).
   */
  private toLegalSeed(
    fiscal: FiscalDataSettings | null,
  ): Partial<LegalDataValue> {
    if (!fiscal) return {};
    const personType: PersonType | undefined =
      fiscal.person_type === 'NATURAL' || fiscal.person_type === 'JURIDICA'
        ? fiscal.person_type
        : undefined;
    const taxRegime = VALID_TAX_REGIMES.includes(
      fiscal.tax_regime as TaxRegime,
    )
      ? (fiscal.tax_regime as TaxRegime)
      : undefined;
    const nitType = VALID_NIT_TYPES.includes(fiscal.nit_type as NitType)
      ? (fiscal.nit_type as NitType)
      : undefined;

    return {
      ...(fiscal.legal_name ? { legal_name: fiscal.legal_name } : {}),
      ...(fiscal.nit ? { nit: fiscal.nit } : {}),
      ...(fiscal.nit_dv ? { nit_dv: fiscal.nit_dv } : {}),
      ...(nitType ? { nit_type: nitType } : {}),
      ...(personType ? { person_type: personType } : {}),
      ...(taxRegime ? { tax_regime: taxRegime } : {}),
      ...(fiscal.ciiu ? { ciiu: fiscal.ciiu } : {}),
      ...(fiscal.fiscal_address
        ? { fiscal_address: fiscal.fiscal_address }
        : {}),
      ...(fiscal.country ? { country: fiscal.country } : {}),
      ...(fiscal.department ? { department: fiscal.department } : {}),
      ...(fiscal.city ? { city: fiscal.city } : {}),
      ...(fiscal.tax_scheme ? { tax_scheme: fiscal.tax_scheme } : {}),
      ...(fiscal.tax_responsibilities?.length
        ? { tax_responsibilities: [...fiscal.tax_responsibilities] }
        : {}),
      ...(fiscal.vat_periodicity
        ? { vat_periodicity: fiscal.vat_periodicity }
        : {}),
      ...(fiscal.municipality_code
        ? { municipality_code: fiscal.municipality_code }
        : {}),
      ...(fiscal.ciiu_code ? { ciiu_code: fiscal.ciiu_code } : {}),
      ...(fiscal.is_withholding_agent !== undefined
        ? { is_withholding_agent: fiscal.is_withholding_agent }
        : {}),
      ...(fiscal.is_self_withholder !== undefined
        ? { is_self_withholder: fiscal.is_self_withholder }
        : {}),
    };
  }

  /** Quita vacíos de un parcial para que un campo en blanco del scan no borre datos. */
  private definedOnly(
    value: Partial<LegalDataValue>,
  ): Partial<LegalDataValue> {
    const out: Partial<LegalDataValue> = {};
    (Object.keys(value) as (keyof LegalDataValue)[]).forEach((key) => {
      const v = value[key];
      if (v === null || v === undefined) return;
      if (typeof v === 'string' && v.trim() === '') return;
      if (Array.isArray(v) && v.length === 0) return;
      (out as Record<string, unknown>)[key] = v;
    });
    return out;
  }
}
