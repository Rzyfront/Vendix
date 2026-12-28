import {
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  model,
  output,
  signal,
} from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription } from 'rxjs';

import {
  AlertBannerComponent,
  ButtonComponent,
  IconComponent,
  ModalComponent,
  SpinnerComponent,
  TextareaComponent,
} from '../../../../../../shared/components';
import { formatDateOnlyUTC } from '../../../../../../shared/utils/date.util';
import {
  OperatingScopePreview,
  OperatingScopeWizardService,
} from '../../operating-scope/services/operating-scope.service';
import {
  FiscalScopeApplyResult,
  FiscalScopeBlocker,
  FiscalScopePreview,
  FiscalScopeScheduledChange,
  FiscalScopeTransferOptions,
  FiscalScopeValue,
  FiscalScopeWizardService,
  OperatingScopeValue,
  humanScheduledDate,
} from '../services/fiscal-scope.service';

/** 1 inicio · 2 revisión · 3 seguir de todos modos (solo al volver) · 4 listo. */
type WizardStep = 1 | 2 | 3 | 4;
const FORCE_REASON_MIN_LENGTH = 10;

const INVALID_COMBINATION = 'FISCAL_SCOPE_INVALID_COMBINATION';
const NOT_PERIOD_START = 'FISCAL_SCOPE_NOT_PERIOD_START';
const NIT_CONFIRMATION = 'FISCAL_SCOPE_NIT_CONFIRMATION_REQUIRED';
const PRINCIPAL_STORE = 'FISCAL_SCOPE_PRINCIPAL_STORE_REQUIRED';

/**
 * Bloqueos que no se pueden forzar (espejo de
 * `NON_FORCEABLE_FISCAL_SCOPE_BLOCKERS` del backend): combinación inválida y
 * DT-79 (inicio de periodo, resoluciones asignadas con numeración usada).
 */
const NON_FORCEABLE_BLOCKER_CODES: ReadonlySet<string> = new Set([
  INVALID_COMBINATION,
  NOT_PERIOD_START,
  'FISCAL_SCOPE_ASSIGNED_RESOLUTIONS_IN_USE',
]);

const BLOCKER_TITLES: Record<string, string> = {
  FISCAL_SCOPE_PENDING_INVOICES: 'Facturas sin enviar a la DIAN',
  FISCAL_SCOPE_PENDING_DIAN_RESPONSE: 'Facturas sin respuesta de la DIAN',
  FISCAL_SCOPE_OPEN_PERIODS: 'Meses sin cerrar en contabilidad',
  FISCAL_SCOPE_NO_ACTIVE_STORES: 'No hay tiendas activas',
  FISCAL_SCOPE_MISSING_DIAN_CONFIG: 'Tiendas sin facturación electrónica',
  FISCAL_SCOPE_MISSING_TAX_ID: 'Tiendas sin NIT',
  FISCAL_SCOPE_OPEN_INTERCOMPANY: 'Cuentas abiertas entre tiendas',
  FISCAL_SCOPE_NOT_PERIOD_START: 'Este mes ya se facturó',
  FISCAL_SCOPE_PREVIOUS_PERIODS_OPEN: 'Meses anteriores sin cerrar',
  FISCAL_SCOPE_PENDING_ACCOUNTING_ENTRIES: 'Asientos contables pendientes',
  FISCAL_SCOPE_ASSIGNED_RESOLUTIONS_IN_USE: 'Numeraciones de tiendas en uso',
  FISCAL_SCOPE_DIFFERENT_NIT_STORES: 'Hay una tienda con otro NIT',
  FISCAL_SCOPE_NUMBERING_COLLISION: 'Dos numeraciones con el mismo prefijo',
  FISCAL_SCOPE_ORGANIZATION_IDENTITY_INCOMPLETE: 'Faltan datos de la empresa',
  FISCAL_SCOPE_PENDING_PAYROLL_RUNS: 'Nóminas sin terminar',
  FISCAL_SCOPE_PENDING_PAYROLL_SETTLEMENTS: 'Liquidaciones sin terminar',
  FISCAL_SCOPE_PENDING_WITHHOLDINGS: 'Retenciones sin registrar',
};

@Component({
  selector: 'app-change-fiscal-scope-wizard',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    IconComponent,
    ModalComponent,
    RouterLink,
    SpinnerComponent,
    TextareaComponent,
  ],
  templateUrl: './change-fiscal-scope-wizard.component.html',
  styleUrl: './change-fiscal-scope-wizard.component.scss',
})
export class ChangeFiscalScopeWizardComponent {
  private readonly service = inject(FiscalScopeWizardService);
  private readonly operatingService = inject(OperatingScopeWizardService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model<boolean>(false);
  readonly currentScope = input.required<FiscalScopeValue>();
  readonly targetScope = input.required<FiscalScopeValue>();
  readonly operatingScope = input.required<OperatingScopeValue>();
  readonly applied = output<FiscalScopeApplyResult>();
  readonly scheduled = output<FiscalScopeScheduledChange>();
  /** Cambió la forma de trabajar, que va antes que la de facturar. */
  readonly operatingApplied = output<void>();
  /** Se perdió la respuesta: la página vuelve a leer el modo real. */
  readonly outcomeUnconfirmed = output<void>();

  readonly step = signal<WizardStep>(1);
  readonly reason = signal('');
  readonly forceReason = signal('');
  readonly understandsConsequences = signal(false);
  readonly previewLoading = signal(false);
  readonly previewError = signal<string | null>(null);
  readonly preview = signal<FiscalScopePreview | null>(null);
  readonly applyLoading = signal(false);
  readonly applyError = signal<string | null>(null);
  readonly applyResult = signal<FiscalScopeApplyResult | null>(null);
  readonly scheduleResult = signal<FiscalScopeScheduledChange | null>(null);
  readonly options = signal<FiscalScopeTransferOptions>({});
  readonly operatingPreview = signal<OperatingScopePreview | null>(null);
  readonly operatingLoading = signal(false);
  readonly operatingError = signal<string | null>(null);

  private previewRequest?: Subscription;

  readonly goingUp = computed(() => this.targetScope() === 'ORGANIZATION');
  readonly transfer = computed(() =>
    this.goingUp() ? (this.preview()?.transfer ?? null) : null,
  );
  readonly needsOperatingChange = computed(() => this.hasBlocker(INVALID_COMBINATION));
  /** Lo que se resuelve aquí mismo se muestra como pregunta, no como bloqueo. */
  readonly visibleBlockers = computed(() => {
    const p = this.preview();
    if (!p) return [];
    return p.blockers.filter(
      (b) =>
        b.code !== INVALID_COMBINATION &&
        b.code !== NIT_CONFIRMATION &&
        b.code !== PRINCIPAL_STORE &&
        !(b.code === NOT_PERIOD_START && p.schedulable_for),
    );
  });
  readonly showNitChoice = computed(
    () => this.hasBlocker(NIT_CONFIRMATION) || this.options().nit !== undefined,
  );
  readonly showPrincipalChoice = computed(
    () =>
      this.hasBlocker(PRINCIPAL_STORE) ||
      (this.options().principal_store_id !== undefined &&
        (this.transfer()?.principal_options.length ?? 0) > 1),
  );
  readonly scheduleDate = computed(() => {
    const date = this.preview()?.schedulable_for;
    return date ? humanScheduledDate(date) : null;
  });
  readonly canApply = computed(() => {
    const p = this.preview();
    return !!p && p.can_apply && p.blockers.length === 0 && !this.previewLoading();
  });
  readonly canSchedule = computed(
    () => !!this.preview()?.schedulable_for && !this.previewLoading(),
  );
  readonly canChangeOperating = computed(() => {
    const p = this.operatingPreview();
    return !!p && p.can_apply && p.blockers.length === 0;
  });
  readonly hasNonForceableBlocker = computed(
    () =>
      this.preview()?.blockers.some((b) => NON_FORCEABLE_BLOCKER_CODES.has(b.code)) ??
      false,
  );
  readonly canShowForceOption = computed(() => {
    const p = this.preview();
    if (!p || p.direction !== 'DOWN' || p.blockers.length === 0) return false;
    return !this.hasNonForceableBlocker();
  });
  readonly canForceApply = computed(
    () =>
      this.understandsConsequences() &&
      this.forceReason().trim().length >= FORCE_REASON_MIN_LENGTH,
  );
  readonly forceReasonRemaining = computed(() =>
    Math.max(0, FORCE_REASON_MIN_LENGTH - this.forceReason().trim().length),
  );
  readonly title = computed(() =>
    this.goingUp() ? 'Facturar como una sola empresa' : 'Facturar con un NIT por tienda',
  );

  scopeLabel(value: FiscalScopeValue): string {
    return value === 'ORGANIZATION' ? 'Una sola empresa' : 'Cada tienda con su NIT';
  }

  formatDate(value: string): string {
    return formatDateOnlyUTC(value);
  }

  scheduledDateLabel(change: FiscalScopeScheduledChange): string {
    return humanScheduledDate(change.scheduled_for);
  }

  resetState(): void {
    this.previewRequest?.unsubscribe();
    this.step.set(1);
    this.reason.set('');
    this.forceReason.set('');
    this.understandsConsequences.set(false);
    this.previewLoading.set(false);
    this.previewError.set(null);
    this.preview.set(null);
    this.applyLoading.set(false);
    this.applyError.set(null);
    this.applyResult.set(null);
    this.scheduleResult.set(null);
    this.options.set({});
    this.operatingPreview.set(null);
    this.operatingLoading.set(false);
    this.operatingError.set(null);
  }

  closeWizard(): void {
    this.isOpen.set(false);
    setTimeout(() => this.resetState(), 250);
  }

  onReasonChange(value: string): void {
    this.reason.set(value || '');
  }

  onForceReasonChange(value: string): void {
    this.forceReason.set(value || '');
  }

  toggleUnderstandsConsequences(event: Event): void {
    const target = event.target as HTMLInputElement | null;
    this.understandsConsequences.set(target?.checked === true);
  }

  goToPreview(): void {
    this.previewRequest?.unsubscribe();
    this.previewLoading.set(true);
    this.previewError.set(null);
    this.applyError.set(null);

    this.previewRequest = this.service
      .preview(this.targetScope(), this.reason(), this.options())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (preview) => {
          this.preview.set(preview);
          this.previewLoading.set(false);
          this.step.set(2);
          if (this.needsOperatingChange()) this.loadOperatingPreview();
        },
        error: (err: HttpErrorResponse) => {
          this.previewLoading.set(false);
          this.previewError.set(this.businessMessageFor(err));
        },
      });
  }

  /** Con otro NIT, la tienda principal elegida antes deja de tener sentido. */
  chooseNit(nit: string): void {
    this.options.set({ nit });
    this.goToPreview();
  }

  choosePrincipal(principal_store_id: number): void {
    this.options.update((current) => ({ ...current, principal_store_id }));
    this.goToPreview();
  }

  /** Primero la forma de trabajar; al terminar vuelve a revisar la de facturar. */
  changeOperatingScope(): void {
    if (!this.canChangeOperating() || this.operatingLoading()) return;
    this.operatingLoading.set(true);
    this.operatingError.set(null);
    this.operatingService
      .apply('ORGANIZATION', this.reason())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.operatingLoading.set(false);
          this.operatingPreview.set(null);
          this.operatingApplied.emit();
          this.goToPreview();
        },
        error: (err: HttpErrorResponse) => {
          this.operatingLoading.set(false);
          this.operatingError.set(this.businessMessageFor(err));
          if (this.isLostAnswer(err)) this.goToPreview();
        },
      });
  }

  applyChange(): void {
    if (!this.canApply()) return;
    this.runApply(false);
  }

  scheduleChange(): void {
    if (!this.canSchedule() || this.applyLoading()) return;
    this.applyLoading.set(true);
    this.applyError.set(null);
    this.service
      .schedule(this.options(), this.reason())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (change) => {
          this.applyLoading.set(false);
          this.scheduleResult.set(change);
          this.step.set(4);
          this.scheduled.emit(change);
        },
        error: (err: HttpErrorResponse) => this.onChangeError(err),
      });
  }

  goToForceConfirm(): void {
    if (!this.canShowForceOption()) return;
    this.applyError.set(null);
    this.understandsConsequences.set(false);
    this.forceReason.set('');
    this.step.set(3);
  }

  forceApplyChange(): void {
    if (!this.canForceApply()) return;
    this.runApply(true);
  }

  goBackToStep1(): void {
    this.previewRequest?.unsubscribe();
    this.previewLoading.set(false);
    this.step.set(1);
    this.previewError.set(null);
  }

  goBackToPreview(): void {
    this.applyError.set(null);
    this.step.set(2);
  }

  blockerRemediationLink(b: { details?: Record<string, unknown> }): string | null {
    const link = b.details?.['remediation_link'];
    return typeof link === 'string' && link.trim() ? link : null;
  }

  blockerTitle(b: FiscalScopeBlocker): string {
    return BLOCKER_TITLES[b.code] ?? 'Falta algo por resolver';
  }

  private hasBlocker(code: string): boolean {
    return this.preview()?.blockers.some((b) => b.code === code) ?? false;
  }

  private loadOperatingPreview(): void {
    this.operatingPreview.set(null);
    this.operatingService
      .preview('ORGANIZATION')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (preview) => this.operatingPreview.set(preview),
        error: (err: HttpErrorResponse) =>
          this.operatingError.set(this.businessMessageFor(err)),
      });
  }

  private runApply(force: boolean): void {
    if (this.applyLoading()) return;
    this.applyLoading.set(true);
    this.applyError.set(null);
    this.applyResult.set(null);

    const reasonToSend = force ? this.forceReason().trim() : this.reason();
    this.service
      .apply(this.targetScope(), reasonToSend, force, this.options())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.applyLoading.set(false);
          this.applyResult.set(result);
          this.step.set(4);
          this.applied.emit(result);
        },
        error: (err: HttpErrorResponse) => this.onChangeError(err),
      });
  }

  private onChangeError(err: HttpErrorResponse): void {
    this.applyLoading.set(false);
    this.applyError.set(this.businessMessageFor(err));
    if (this.isLostAnswer(err)) {
      this.outcomeUnconfirmed.emit();
      return;
    }
    const blockers = this.extractBlockers(err);
    const preview = this.preview();
    if (err?.status === 409 && blockers.length > 0 && preview) {
      this.preview.set({
        ...preview,
        blockers,
        can_apply: false,
        schedulable_for: null,
      });
      this.step.set(2);
    }
  }

  /** Sin respuesta del servidor el cambio pudo quedar hecho. */
  private isLostAnswer(err: HttpErrorResponse): boolean {
    return !err?.status || err.status === 502 || err.status === 504;
  }

  private businessMessageFor(err: HttpErrorResponse): string {
    if (this.isLostAnswer(err)) {
      return 'Se perdió la conexión. Revisa cuál es el modo actual antes de intentarlo de nuevo.';
    }
    if (err.status === 401 || err.status === 403) {
      return 'No tienes permiso para hacer este cambio. Pídeselo a quien administra la organización.';
    }
    if (err.status === 409 && this.extractBlockers(err).length > 0) {
      return 'No se cambió nada: apareció algo por resolver. Revísalo abajo.';
    }
    if (err.status >= 500) {
      return 'El sistema está ocupado y no se cambió nada. Inténtalo en un minuto.';
    }
    const msg = err.error?.message;
    if (Array.isArray(msg)) return msg.filter(Boolean).join('. ');
    if (typeof msg === 'string' && msg.trim()) return msg;
    return 'No se pudo hacer el cambio. Todo sigue como estaba.';
  }

  private extractBlockers(err: HttpErrorResponse): FiscalScopeBlocker[] {
    const payload = err?.error;
    const blockers =
      payload?.blockers ?? payload?.message?.blockers ?? payload?.details?.blockers;
    return Array.isArray(blockers) ? blockers : [];
  }
}
