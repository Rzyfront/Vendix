import {
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';

import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  DialogService,
  IconComponent,
  ItemListCardConfig,
  ResponsiveDataViewComponent,
  SpinnerComponent,
  StickyHeaderComponent,
  TableColumn,
  ToastService,
} from '../../../../../shared/components';
import { formatDateOnlyUTC } from '../../../../../shared/utils/date.util';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { SAME_NIT_GUIDE_PARAMS } from '../../../../../shared/components/same-nit-notice/same-nit.model';
import { SameNitGuideComponent } from './components/same-nit-guide.component';
import { ChangeFiscalScopeWizardComponent } from './components/change-fiscal-scope-wizard.component';
import {
  FiscalScopeApplyResult,
  FiscalScopeAuditLogEntry,
  FiscalScopeCurrentState,
  FiscalScopeValue,
  FiscalScopeWizardService,
  humanScheduledDate,
} from './services/fiscal-scope.service';
import { panelHour } from '../../../../../shared/utils/panel-reading.util';

type FiscalScopeAuditLogRow = FiscalScopeAuditLogEntry & {
  changeLabel: string;
  reasonLabel: string;
  userLabel: string;
};

@Component({
  selector: 'app-fiscal-scope',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    ChangeFiscalScopeWizardComponent,
    IconComponent,
    ResponsiveDataViewComponent,
    RouterLink,
    SameNitGuideComponent,
    SpinnerComponent,
    StickyHeaderComponent,
  ],
  templateUrl: './fiscal-scope.component.html',
  styleUrl: './fiscal-scope.component.scss',
})
export class FiscalScopeComponent {
  private readonly service = inject(FiscalScopeWizardService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly authFacade = inject(AuthFacade);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);

  /** QUI-1451: solo para quien llega desde el aviso de NIT repetido. */
  readonly showSameNitGuide =
    inject(ActivatedRoute).snapshot.queryParamMap.get('guia') === SAME_NIT_GUIDE_PARAMS.guia;

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly state = signal<FiscalScopeCurrentState | null>(null);
  readonly wizardOpen = signal(false);
  readonly pendingTarget = signal<FiscalScopeValue>('STORE');

  readonly current = computed<FiscalScopeValue>(
    () => this.state()?.current ?? 'STORE',
  );
  readonly operatingScope = computed(() => this.state()?.operating_scope ?? 'STORE');
  readonly editable = computed(
    () => this.state()?.editable === true && !this.loading(),
  );
  readonly currentLabel = computed(() =>
    this.current() === 'ORGANIZATION'
      ? 'Una sola empresa con un NIT'
      : 'Cada tienda con su NIT',
  );
  /** El asistente cambia primero la forma de trabajar y después la de facturar. */
  readonly needsOperatingChange = computed(
    () => this.current() === 'STORE' && this.operatingScope() === 'STORE',
  );
  readonly scheduledChange = computed(() =>
    this.current() === 'STORE' ? (this.state()?.scheduled_change ?? null) : null,
  );
  readonly scheduledDate = computed(() => {
    const change = this.scheduledChange();
    return change ? humanScheduledDate(change.scheduled_for) : '';
  });
  readonly cancelling = signal(false);
  readonly auditLog = computed<FiscalScopeAuditLogRow[]>(() =>
    (this.state()?.audit_log_recent ?? []).map((entry) => ({
      ...entry,
      changeLabel: this.changeLabel(entry),
      reasonLabel: this.reasonLabel(entry.reason),
      userLabel: this.userLabel(entry.changed_by_user_id),
    })),
  );

  readonly auditColumns: TableColumn[] = [
    {
      key: 'changed_at',
      label: 'Fecha',
      sortable: true,
      priority: 1,
      transform: (value: string) => this.formatTimestamp(value),
    },
    { key: 'changeLabel', label: 'Cambio', priority: 1 },
    { key: 'userLabel', label: 'Usuario', priority: 2 },
    {
      key: 'reasonLabel',
      label: 'Razón',
      priority: 3,
      defaultValue: 'Sin razón registrada',
    },
  ];

  readonly auditCardConfig: ItemListCardConfig = {
    titleKey: 'changed_at',
    titleTransform: (item: FiscalScopeAuditLogRow) =>
      this.formatTimestamp(item.changed_at),
    subtitleKey: 'changeLabel',
    avatarFallbackIcon: 'history',
    avatarShape: 'circle',
    footerKey: 'userLabel',
    footerLabel: 'Usuario',
    detailKeys: [
      { key: 'reasonLabel', label: 'Razón', icon: 'message-square' },
    ],
  };

  constructor() {
    this.loadCurrent();
  }

  loadCurrent(): void {
    this.loading.set(true);
    this.error.set(null);

    this.service
      .getCurrent()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (value) => {
          this.state.set(value);
          this.loading.set(false);
        },
        error: (err: HttpErrorResponse) => {
          this.loading.set(false);
          this.error.set(this.humanError(err));
        },
      });
  }

  selectScope(target: FiscalScopeValue): void {
    if (!this.editable() || target === this.current()) return;
    this.pendingTarget.set(target);
    this.wizardOpen.set(true);
  }

  openWizardForToggle(): void {
    if (!this.editable()) return;
    const target: FiscalScopeValue =
      this.current() === 'ORGANIZATION' ? 'STORE' : 'ORGANIZATION';
    this.selectScope(target);
  }

  async cancelSchedule(): Promise<void> {
    if (this.cancelling()) return;
    const confirmed = await this.dialog.confirm({
      title: 'Cancelar el cambio programado',
      message: `Tus tiendas seguirán facturando como hoy después del ${this.scheduledDate()}.`,
      confirmText: 'Sí, cancelarlo',
      cancelText: 'Dejarlo programado',
    });
    if (!confirmed) return;
    this.cancelling.set(true);
    this.service
      .cancelSchedule()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.cancelling.set(false);
          this.toast.success('Cambio programado cancelado. Todo sigue igual.');
          this.loadCurrent();
        },
        error: (err: HttpErrorResponse) => {
          this.cancelling.set(false);
          this.toast.error(this.humanError(err));
          // Pudo aplicarse o cancelarse mientras tanto.
          this.loadCurrent();
        },
      });
  }

  onOperatingApplied(): void {
    this.loadCurrent();
    this.authFacade.refreshUser();
  }

  onApplied(_result: FiscalScopeApplyResult): void {
    this.loadCurrent();
    this.authFacade.refreshUser();
  }

  formatTimestamp(value: string): string {
    if (!value) return '-';
    try {
      return new Date(value).toLocaleString('es-CO', panelHour({
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }));
    } catch {
      return formatDateOnlyUTC(value);
    }
  }

  scopeLabel(value: FiscalScopeValue | null | undefined): string {
    if (!value) return '-';
    return value === 'ORGANIZATION' ? 'Una sola empresa' : 'Cada tienda con su NIT';
  }

  operatingLabel(): string {
    return this.operatingScope() === 'ORGANIZATION'
      ? 'Tus tiendas trabajan juntas'
      : 'Cada tienda trabaja por separado';
  }

  scopeCardClasses(scope: FiscalScopeValue): string {
    const selected = this.current() === scope;
    const disabled = !this.editable();
    return [
      'w-full rounded-2xl border p-5 text-left transition-all duration-200',
      'focus:outline-none focus:ring-2 focus:ring-primary/40',
      disabled ? 'cursor-not-allowed opacity-60' : 'hover:-translate-y-0.5',
      selected
        ? 'border-primary bg-primary/5 shadow-sm ring-1 ring-primary/20'
        : 'border-[var(--color-border)] bg-surface hover:border-primary/50 hover:shadow-md',
    ].join(' ');
  }

  private changeLabel(entry: FiscalScopeAuditLogEntry): string {
    return `${this.scopeLabel(entry.previous_value)} → ${this.scopeLabel(entry.new_value)}`;
  }

  private reasonLabel(value: string | null | undefined): string {
    return value?.trim() || 'Sin razón registrada';
  }

  private userLabel(value: number | null | undefined): string {
    return value ? `#${value}` : 'Sistema';
  }

  private humanError(err: HttpErrorResponse): string {
    const status = err?.status;
    if (status === 0 || status === undefined) {
      return 'No se pudo conectar con el servidor.';
    }
    if (status === 401 || status === 403) {
      return 'No tienes permiso para ver o cambiar cómo facturan tus tiendas.';
    }
    const payload: any = err?.error;
    const msg = payload?.message;
    if (Array.isArray(msg)) return msg.filter(Boolean).join('. ');
    if (typeof msg === 'string' && msg.trim()) return msg;
    return 'No se pudo cargar cómo facturan tus tiendas.';
  }
}
