import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import {
  FormBuilder,
  FormControl,
  FormGroup,
  FormsModule,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { startWith } from 'rxjs/operators';

import {
  ButtonComponent,
  CardComponent,
  EmptyStateComponent,
  ItemListCardConfig,
  ModalComponent,
  ResponsiveDataViewComponent,
  SelectorComponent,
  SelectorOption,
  SortDirection,
  SpinnerComponent,
  StatsComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../../shared/components';
import { AccountSelectComponent } from '../../../../../../shared/components/account-select/account-select.component';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { AccountMapping } from '../../interfaces/superadmin-fiscal.interface';
import { SuperadminFiscalService } from '../../services/superadmin-fiscal.service';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { mappingPlanName, mappingStatusLine, suspenseConsequence } from '../../../../store/accounting/components/shared/accounting-finder';

const PREFIX_OPTIONS: SelectorOption[] = [
  { value: '', label: 'Todos los prefijos' },
  { value: 'saas_', label: 'SaaS' },
  { value: 'invoice', label: 'Facturas' },
  { value: 'payment', label: 'Pagos' },
  { value: 'expense', label: 'Gastos' },
  { value: 'payroll', label: 'Nómina' },
  { value: 'inventory', label: 'Inventario' },
  { value: 'tax', label: 'Impuestos' },
];

/**
 * EL FORMULARIO GUARDA EL ID, NO EL CÓDIGO.
 *
 * Antes era `account_code: FormControl<string>` y el submit no lo miraba: mandaba
 * `m.override_account_id ?? m.account_id`, o sea la cuenta que el mapeo YA tenía.
 * Elegir otra cuenta y guardar devolvía 200 y un toast de éxito sin cambiar nada.
 *
 * `SetMappingOverrideDto` exige `account_id: number`, y `app-account-select` es
 * un CVA cuyo valor ya es ese id: el formulario y el contrato del backend hablan
 * la misma moneda, sin traducción intermedia que se pueda olvidar.
 */
interface OverrideForm {
  account_id: FormControl<number | null>;
}

/**
 * Balance-group members (e.g. the cash receipt of a receivable) use the same
 * account as their canonical key and are edited there: the backend marks them
 * with `follows_key` / `follows_label`.
 */
type MappingRow = AccountMapping & {
  follows_key?: string;
  follows_label?: string;
  follows_notice?: string;
};

interface MappingStats {
  total: number;
  defaults: number;
  organization: number;
  partner: number;
}

/** Badge colour of each state line tone (same tones as the store screen). */
const STATUS_TONE_COLORS: Record<string, string> = {
  success: 'var(--color-success)',
  info: 'var(--color-info)',
  warning: 'var(--color-warning)',
  error: 'var(--color-error)',
};

@Component({
  selector: 'app-account-mappings',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    FormsModule,
    ButtonComponent,
    CardComponent,
    EmptyStateComponent,
    ModalComponent,
    ResponsiveDataViewComponent,
    SelectorComponent,
    SpinnerComponent,
    StatsComponent,
    AccountSelectComponent,
  ],
  template: `
    <div class="w-full">
      <!-- Stats: sticky on mobile, static on desktop -->
      <div
        class="stats-container sticky top-header-tabs z-20 bg-background md:static md:bg-transparent"
      >
        @if (stats(); as s) {
          <app-stats
            title="Total Mapeos"
            [value]="s.total"
            iconName="link"
            iconBgColor="bg-blue-100"
            iconColor="text-blue-600"
            [clickable]="false"
          />
          <app-stats
            title="Por Defecto"
            [value]="s.defaults"
            iconName="lock"
            iconBgColor="bg-gray-100"
            iconColor="text-gray-600"
            [clickable]="false"
          />
          <app-stats
            title="Organización"
            [value]="s.organization"
            iconName="building-2"
            iconBgColor="bg-emerald-100"
            iconColor="text-emerald-600"
            [clickable]="false"
          />
          <app-stats
            title="Partner"
            [value]="s.partner"
            iconName="handshake"
            iconBgColor="bg-purple-100"
            iconColor="text-purple-600"
            [clickable]="false"
          />
        }
      </div>

      <!-- Unified container: sticky search header + data -->
      <app-card
        [responsive]="true"
        [padding]="false"
        customClasses="md:min-h-[400px]"
      >
        <!-- Filter header (sticky on mobile) -->
        <div
          class="sticky top-header-tabs-search z-10 bg-background px-2 py-1.5 -mt-[5px]
                 md:mt-0 md:static md:bg-transparent md:px-4 md:py-4 md:border-b md:border-border"
        >
          <div
            class="flex flex-col gap-2 md:flex-row md:justify-between md:items-center md:gap-4"
          >
            <h2
              class="text-[13px] font-bold text-gray-600 tracking-wide
                     md:text-lg md:font-semibold md:text-text-primary"
            >
              Conceptos contables ({{ mappings().length }})
            </h2>
            <div class="w-full md:w-72">
              <app-selector
                size="sm"
                variant="outline"
                label="Filtrar por prefijo"
                [options]="prefixOptions"
                [ngModel]="prefixFilter()"
                (ngModelChange)="onPrefixChange($any($event))"
              />
            </div>
          </div>
        </div>

        <!-- Data content -->
        <div class="relative p-2 md:p-4">
          @if (loading()) {
            <div class="p-4 md:p-6 text-center">
              <app-spinner size="md" label="Cargando mapeos…" />
            </div>
          }

          @if (!loading() && mappings().length === 0) {
            <app-empty-state
              icon="link"
              title="Sin mapeos"
              description="No hay mapeos contables para el prefijo seleccionado."
              [showActionButton]="false"
            />
          }

          @if (!loading() && mappings().length > 0) {
            <app-responsive-data-view
              [data]="rows()"
              [columns]="columns"
              [cardConfig]="cardConfig"
              [actions]="actions"
              [loading]="loading()"
              [sortable]="true"
              (sort)="onSort($event)"
              (rowClick)="onRowClick($any($event))"
            />
          }
        </div>
      </app-card>
    </div>

    <!-- Override modal -->
    <app-modal
      [isOpen]="modalOpen()"
      title="Cuenta del concepto"
      [subtitle]="overrideSubtitle()"
      size="md"
      (closed)="closeModal()"
    >
      <form
        [formGroup]="form"
        (ngSubmit)="onSubmit()"
        class="space-y-4"
        autocomplete="off"
      >
        <div>
          <label
            class="block text-sm font-medium text-[var(--color-text-primary)] mb-1.5"
          >
            Cuenta PUC destino
            <span class="text-[var(--color-destructive)]">*</span>
          </label>
          <!--
            app-account-select y no app-selector con [ngModel]. Dos motivos, y
            ninguno es de gusto:

            1. ngModel dentro de un formGroup sin standalone lanza NG01350 en
               tiempo de ejecución y aborta la detección de cambios — el modal
               entero quedaba muerto al abrirse.
            2. app-selector recibía las 200 primeras cuentas cargadas de una:
               con un PUC completo la cuenta buscada podía sencillamente no
               estar en la lista. Este selector busca en el servidor por código
               o por nombre y arranca con 5.
          -->
          <app-account-select
            formControlName="account_id"
            scope="super-admin/fiscal"
            [allowedPrefixes]="selectedMapping()?.allowed_prefixes ?? noPrefixes"
            placeholder="Busca por código o nombre…"
          />
          @if (selectedAccountProblem(); as problem) {
            <p class="text-xs text-error mt-1.5" role="alert">{{ problem }}</p>
          } @else {
            <p class="text-xs text-text-secondary mt-1.5">
              Cuenta actual: {{ selectedAccountCode() }} —
              {{ selectedPlanName() }}
            </p>
          }
        </div>
      </form>

      <div slot="footer" class="flex items-center justify-end gap-2">
        @if (canReset(selectedMapping())) {
          <app-button
            variant="outline-danger"
            size="md"
            label="Volver a la cuenta del sistema"
            (clicked)="onReset()"
          />
        }
        <app-button
          variant="outline"
          size="md"
          label="Cancelar"
          (clicked)="closeModal()"
        />
        <app-button
          variant="primary"
          size="md"
          label="Guardar cuenta"
          [loading]="saving()"
          [disabled]="saveDisabled()"
          (clicked)="onSubmit()"
        />
      </div>
    </app-modal>
  `,
})
export class AccountMappingsComponent {
  private readonly api = inject(SuperadminFiscalService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly fb = inject(FormBuilder);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);

  readonly mappings = signal<AccountMapping[]>([]);
  readonly loading = signal<boolean>(false);
  readonly saving = signal<boolean>(false);
  readonly prefixFilter = signal<string>('');
  readonly modalOpen = signal<boolean>(false);
  readonly selectedMapping = signal<AccountMapping | null>(null);
  readonly noPrefixes: readonly string[] = [];

  readonly prefixOptions: SelectorOption[] = PREFIX_OPTIONS;

  /**
   * Rows as shown: the state line is the backend resolver decision rendered by
   * the shared helper (same D5 texts as the store and organization screens).
   * It is never assumed `ok` after saving: the list is reloaded instead.
   */
  readonly rows = computed(() =>
    (this.mappings() as MappingRow[]).map((row) => {
      // r14 H7: the name column shows the account's name in the plan.
      // L42: the column shows the account the engine really uses (effective)
      // and its plan name; L43: the concept label, never the technical key.
      const m = {
        ...row,
        shown_account_code: row.effective_account_code || row.account_code,
        description:
          row.effective_account_name || mappingPlanName(row) || row.description,
        concept_label: row.concept_label ?? row.mapping_key,
      };
      if (m.follows_key) {
        return {
          ...m,
          status_text:
            m.follows_notice ??
            `Usa la misma cuenta que «${m.follows_label ?? m.follows_key}»; cámbiala allí.`,
          status_tone: 'info' as string | null,
        };
      }
      const line = mappingStatusLine({ ...m, source: undefined });
      return { ...m, status_text: line?.text ?? '', status_tone: line?.tone ?? null };
    }),
  );

  /**
   * QUI-1233: en estas filas el motor no usa la cuenta configurada sino la
   * transitoria del plan, así que «Cuenta actual» nombra esa.
   */
  private readonly selectedUsesSuspense = computed(() => {
    const status = this.selectedMapping()?.account_status;
    return status === 'meaning_mismatch' || status === 'missing';
  });

  /** r14 H7: the account's name in the plan when it exists, else the catalog's. */
  readonly selectedPlanName = computed(() => {
    const m = this.selectedMapping();
    if (!m) return '';
    if (this.selectedUsesSuspense()) {
      return m.suspense_account_name || 'Partidas por Clasificar';
    }
    return m.effective_account_name || mappingPlanName(m);
  });

  readonly selectedAccountCode = computed(() => {
    const m = this.selectedMapping();
    if (!m) return '';
    if (this.selectedUsesSuspense()) return m.suspense_account_code ?? '';
    return m.effective_account_code || m.account_code;
  });

  /** Aviso en rojo cuando no hay una transitoria concreta que mostrar. */
  readonly selectedAccountProblem = computed(() => {
    const m = this.selectedMapping();
    if (!m || !this.selectedUsesSuspense() || m.suspense_account_code) return null;
    return `Este concepto no tiene una cuenta válida. ${suspenseConsequence({ ...m, source: undefined })}`;
  });

  readonly overrideSubtitle = computed(() => {
    const m = this.selectedMapping();
    if (!m) return '';
    return `Concepto: ${m.concept_label ?? m.mapping_key}`;
  });

  // ─── Stats derivadas de la cascada (default/org/partner) ───────────────
  readonly stats = computed<MappingStats>(() => {
    const list = this.mappings();
    return {
      total: list.length,
      defaults: list.filter((m) => (m.source ?? 'default') === 'default').length,
      organization: list.filter((m) => m.source === 'organization').length,
      partner: list.filter((m) => m.source === 'partner').length,
    };
  });

  // ─── Form ──────────────────────────────────────────────────────────────
  readonly form: FormGroup<OverrideForm> = this.fb.group<OverrideForm>({
    account_id: this.fb.control<number | null>(null, {
      validators: [Validators.required],
    }),
  });

  private readonly formStatus = toSignal(
    this.form.statusChanges.pipe(startWith(this.form.status)),
    { initialValue: this.form.status },
  );
  readonly formInvalid = computed(() => this.formStatus() !== 'VALID');

  /** Account preloaded in the modal; «Guardar» stays off until the value differs. */
  private readonly initialAccountId = signal<number | null>(null);
  private readonly formAccountId = toSignal(
    this.form.controls.account_id.valueChanges.pipe(
      startWith(this.form.controls.account_id.value),
    ),
    { initialValue: null as number | null },
  );
  readonly saveDisabled = computed(
    () =>
      this.formInvalid() || this.formAccountId() === this.initialAccountId(),
  );

  // ─── Table config ───────────────────────────────────────────────────────
  readonly columns: TableColumn[] = [
    {
      key: 'concept_label',
      label: 'Concepto',
      sortable: true,
      priority: 1,
    },
    {
      key: 'shown_account_code',
      label: 'Cuenta',
      width: '160px',
      priority: 1,
    },
    {
      key: 'description',
      label: 'Nombre cuenta',
      priority: 1,
    },
    {
      key: 'source',
      label: 'Origen',
      width: '120px',
      align: 'center',
      priority: 2,
      badge: true,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorMap: {
          default: 'var(--color-text-muted)',
          organization: 'var(--color-info)',
          partner: 'var(--color-secondary)',
        },
      },
      transform: (v: string) => v ?? 'default',
    },
    {
      key: 'status_text',
      label: 'Estado',
      priority: 2,
      badge: true,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorFn: (_value: string, item?: { status_tone?: string | null }) =>
          STATUS_TONE_COLORS[item?.status_tone ?? ''] ?? null,
      },
    },
  ];

  readonly actions: TableAction[] = [
    {
      label: 'Cambiar cuenta',
      icon: 'edit-2',
      variant: 'primary',
      show: (item: MappingRow) => !item.follows_key,
      action: (item: AccountMapping) => this.openModal(item),
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'concept_label',
    subtitleKey: 'description',
    avatarFallbackIcon: 'link',
    avatarShape: 'square',
    detailKeys: [
      { key: 'shown_account_code', label: 'Cuenta' },
      { key: 'source', label: 'Origen' },
      { key: 'status_text', label: 'Estado' },
    ],
  };

  constructor() {
    // Ya no se precargan 200 cuentas al montar: `app-account-select` pide sus
    // 5 primeras cuando se abre y el resto por búsqueda en servidor.
    effect(() => {
      // Reload when prefix changes.
      const p = this.prefixFilter();
      this.loadMappings(p || undefined);
    });
  }

  // ─── Loaders ────────────────────────────────────────────────────────────
  private loadMappings(prefix?: string): void {
    this.loading.set(true);
    this.api
      .getAccountMappings(prefix)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (list) => {
          this.mappings.set(list);
          this.loading.set(false);
        },
        error: (err: unknown) => {
          this.toast.error(parseApiError(err).userMessage);
          this.loading.set(false);
        },
      });
  }

  // ─── Handlers ───────────────────────────────────────────────────────────
  onPrefixChange(value: string): void {
    this.prefixFilter.set(value);
  }

  onSort(_event: { column: string; direction: SortDirection }): void {
    // client-side sort would happen here in V2
  }

  onRowClick(item: AccountMapping): void {
    this.openModal(item);
  }

  // ─── Modal ──────────────────────────────────────────────────────────────
  openModal(item: AccountMapping): void {
    // A balance-group member is edited in its canonical key.
    if ((item as MappingRow).follows_key) return;
    this.selectedMapping.set(item);
    // L42: `equivalent` precarga la cuenta efectiva (la que usa el motor);
    // `meaning_mismatch` y `missing` no precargan nada (la cuenta del sistema
    // no sirve ahí). Así «Guardar» exige una elección real.
    // `app-account-select` hidrata el chip por id contra el backend.
    let preload: number | null;
    switch (item.account_status) {
      case 'equivalent':
        preload = item.effective_account_id ?? null;
        break;
      case 'meaning_mismatch':
      case 'missing':
        preload = null;
        break;
      default:
        preload = item.account_id ?? null;
    }
    this.initialAccountId.set(preload);
    this.form.reset({ account_id: preload });
    this.modalOpen.set(true);
  }

  closeModal(): void {
    this.modalOpen.set(false);
    this.selectedMapping.set(null);
  }

  onSubmit(): void {
    // Enter dentro del formulario envía aunque «Guardar» esté deshabilitado.
    if (this.saveDisabled()) return;
    const m = this.selectedMapping();
    if (!m) return;
    // LA CUENTA QUE ELIGIÓ EL USUARIO, no la que el mapeo ya tenía. La versión
    // anterior mandaba `m.override_account_id ?? m.account_id`, así que guardar
    // reescribía el mismo valor: 200, toast de éxito, y el override sin cambiar.
    const target_id = this.form.controls.account_id.value;
    if (target_id == null) {
      this.toast.error('Elige la cuenta PUC destino antes de guardar.');
      return;
    }
    this.saving.set(true);
    this.api
      .setMappingOverride(m.mapping_key, target_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.saving.set(false);
          this.toast.success(`Cuenta guardada para «${m.concept_label ?? m.mapping_key}».`);
          this.closeModal();
          this.loadMappings(this.prefixFilter() || undefined);
        },
        error: (err: unknown) => {
          this.saving.set(false);
          this.toast.error(parseApiError(err).userMessage);
        },
      });
  }

  /**
   * r3 H9 — the backend returns `source: 'organization'` for a stored platform
   * row (chosen by a person or by the system) and `'default'` when there is
   * none: only a stored row can go back to the system account.
   */
  canReset(m: AccountMapping | null | undefined): boolean {
    return !!m && (m.source ?? 'default') !== 'default';
  }

  async onReset(): Promise<void> {
    const m = this.selectedMapping();
    if (!this.canReset(m) || !m) return;
    const confirmed = await this.dialog.confirm({
      title: 'Volver a la cuenta del sistema',
      message: `Esto borra la cuenta elegida para «${m.concept_label ?? m.mapping_key}» y deja la cuenta del sistema. Los asientos ya contabilizados no cambian. ¿Quieres continuar?`,
      confirmText: 'Volver a la del sistema',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    this.saving.set(true);
    this.api
      .resetMappingOverride(m.mapping_key)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.saving.set(false);
          this.toast.success(`Cuenta del sistema restablecida para «${m.concept_label ?? m.mapping_key}».`);
          this.closeModal();
          this.loadMappings(this.prefixFilter() || undefined);
        },
        error: (err: unknown) => {
          this.saving.set(false);
          this.toast.error(parseApiError(err).userMessage);
        },
      });
  }
}
