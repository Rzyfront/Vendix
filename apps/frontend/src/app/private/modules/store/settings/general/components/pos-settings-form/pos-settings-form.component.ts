import {
  Component,
  OnInit,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  Injector,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { ReactiveFormsModule, FormGroup, FormControl } from '@angular/forms';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import { SettingToggleComponent } from '../../../../../../../shared/components/setting-toggle/setting-toggle.component';
import { SelectorComponent, SelectorOption } from '../../../../../../../shared/components/selector/selector.component';
import { AlertBannerComponent } from '../../../../../../../shared/components/alert-banner/alert-banner.component';
import { BadgeComponent } from '../../../../../../../shared/components/badge/badge.component';
import { TooltipComponent } from '../../../../../../../shared/components/tooltip/tooltip.component';
import { ExpandableCardComponent } from '../../../../../../../shared/components/expandable-card/expandable-card.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import {
  PosSettings,
  BusinessHours,
  LayoutMode,
  ScaleSettings,
  ScaleDeviceConfig,
  VariableBarcodeFormat,
} from '../../../../../../../core/models/store-settings.interface';
import { resolvePosLayout } from '../../../../../../../core/utils/layout-mode.util';
import { PosScaleService } from '../../../../pos/services/pos-scale.service';
import { PosCashRegisterService } from '../../../../pos/services/pos-cash-register.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { DialogService } from '../../../../../../../shared/components/dialog/dialog.service';
import { VariableBarcodeFormatsModalComponent } from '../variable-barcode-formats-modal.component';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { WeeklyHoursEditorComponent } from '../../../../../../../shared/components/weekly-hours-editor/weekly-hours-editor.component';
import {
  WeekHoursDay,
  summarizeWeek,
  validateWeek,
  weekFromPosHours,
  weekToPosHours,
} from '../../../../../../../shared/components/weekly-hours-editor/weekly-hours.util';
import { agendaQueryParams, AGENDA_ROUTE } from '../../../../scheduling/scheduling-tabs';

@Component({
  selector: 'app-pos-settings-form',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    RouterLink,
    SettingToggleComponent,
    ToggleComponent,
    SelectorComponent,
    InputComponent,
    AlertBannerComponent,
    BadgeComponent,
    TooltipComponent,
    ExpandableCardComponent,
    IconComponent,
    ButtonComponent,
    VariableBarcodeFormatsModalComponent,
    WeeklyHoursEditorComponent,
  ],
  templateUrl: './pos-settings-form.component.html',
  styleUrls: ['./pos-settings-form.component.scss'],
})
export class PosSettingsForm implements OnInit {
  readonly settings = input.required<PosSettings>();
  readonly settingsLoaded = input<boolean>(false);
  /** Link to Agenda → Horario (store admin only; the organization modal hides it). */
  readonly showAgendaLink = input<boolean>(true);
  readonly settingsChange = output<PosSettings>();

  /**
   * El esqueleto sólo tiene sentido mientras no hay datos que pintar.
   *
   * `settingsLoaded` es opcional y hay consumidores que no lo pasan (el modal de
   * configuración de tienda de la organización), así que atarlo únicamente a esa
   * bandera dejaba el formulario en esqueleto permanente aunque los ajustes ya
   * hubieran llegado por `settings`. Se cae al dato real, que es la autoridad.
   */
  readonly showSkeleton = computed(
    () => !this.settingsLoaded() && !this.settings(),
  );

  /** Bloques colapsados por defecto para que la vista de entrada sea corta. */
  readonly scaleAdvancedOpen = signal(false);
  readonly scheduleOpen = signal(false);

  /** Espejo en signal de `cash_register.enabled` (el control no es reactivo). */
  readonly cashRegisterEnabled = signal(false);

  /** Espejos en signal de `scale.enabled` y `barcode_scanner.enabled`. */
  readonly scaleOn = signal(false);
  readonly barcodeScannerOn = signal(false);
  readonly variableBarcodesOn = signal(false);
  readonly variableBarcodesModalOpen = signal(false);
  readonly variableBarcodeFormats = signal<VariableBarcodeFormat[]>([]);
  readonly activeVariableBarcodeFormats = computed(
    () => this.variableBarcodeFormats().filter((f) => f.enabled).length,
  );
  /** Contador del botón: "2 activos", "1 activo de 3" o "Sin formatos configurados". */
  readonly variableBarcodeFormatsLabel = computed(() => {
    const total = this.variableBarcodeFormats().length;
    if (total === 0) return 'Sin formatos configurados';
    const active = this.activeVariableBarcodeFormats();
    const text = `${active} activo${active === 1 ? '' : 's'}`;
    return active === total ? text : `${text} de ${total}`;
  });
  /** Qué falta encender para que aparezca la configuración de etiquetas. */
  readonly variableBarcodeMissingText = computed(() => {
    const missing: string[] = [];
    if (!this.scaleOn()) missing.push('«Habilitar Ventas por Peso»');
    if (!this.barcodeScannerOn()) missing.push('«Lector de Código de Barras»');
    return missing.join(' y ');
  });

  private destroyRef = inject(DestroyRef);
  private authFacade = inject(AuthFacade);

  constructor(
    private scaleService: PosScaleService,
    private toastService: ToastService,
    private cashRegisterService: PosCashRegisterService,
    private dialogService: DialogService,
    private router: Router,
  ) {
    effect(() => {
      const current = this.settings();
      if (current) {
        this.form.patchValue(
          {
            ...current,
            business_hours: current.business_hours || this.getDefaultBusinessHours(),
            seller_code_enabled: current.seller_code_enabled ?? false,
            seller_code_required: current.seller_code_required ?? false,
            layout_mode: resolvePosLayout(current),
            barcode_scanner: {
              enabled: current.barcode_scanner?.enabled ?? null,
              variable_barcodes: {
                enabled: current.barcode_scanner?.variable_barcodes?.enabled ?? false,
                formats: current.barcode_scanner?.variable_barcodes?.formats ?? [],
              },
            },
            // QUI-1171 — «Cierre de caja ciego» apagado por defecto: una tienda
            // sin la clave (o sin el bloque) conserva el cierre normal.
            cash_register: {
              ...(current.cash_register ?? {}),
              blind_close: current.cash_register?.blind_close ?? false,
              // QUI-1288 — apagado por defecto: el cierre impreso no cambia.
              include_products_in_close:
                current.cash_register?.include_products_in_close ?? false,
              reversals_detail_in_close:
                current.cash_register?.reversals_detail_in_close ?? true,
            },
            tips: {
              enabled: current.tips?.enabled ?? this.authFacade.isRestaurant(),
              suggested_enabled: current.tips?.suggested_enabled ?? false,
              suggested_type: current.tips?.suggested_type ?? 'percentage',
              suggested_value: current.tips?.suggested_value ?? 10,
            },
          },
          { emitEvent: false },
        );
        this.syncDependentControlsState();
        this.syncVariableBarcodeMirrors();
        this.syncHoursWeek();
      }
    });
  }

  form: FormGroup = new FormGroup({
    allow_anonymous_sales: new FormControl<boolean | null>(null),
    // Decisión del usuario 2026-08-31 — habilita «Venta con nombre o
    // referencia» en el wizard del POS (alias, customer_id=null).
    allow_alias_sales: new FormControl<boolean | null>(null),
    // QUI-1284 — código de vendedor en el POS (apagado por defecto).
    seller_code_enabled: new FormControl<boolean | null>(null),
    seller_code_required: new FormControl<boolean | null>(null),
    anonymous_sales_as_default: new FormControl<boolean | null>(null),
    business_hours: new FormControl<Record<string, BusinessHours> | null>(null),
    schedule_mode: new FormControl<'continuous' | 'custom'>('continuous'),
    enable_schedule_validation: new FormControl<boolean | null>(null),
    show_onscreen_keypad: new FormControl<boolean | null>(null),
    layout_mode: new FormControl<LayoutMode>('graphic'),
    auto_print_receipt: new FormControl<boolean | null>(null),
    allow_price_edit: new FormControl<boolean | null>(null),
    allow_discount: new FormControl<boolean | null>(null),
    max_discount_percentage: new FormControl<number | null>(null),
    allow_refund_without_approval: new FormControl<boolean | null>(null),
    scale: new FormGroup({
      enabled: new FormControl<boolean | null>(null),
      allow_manual_weight_entry: new FormControl<boolean | null>(null),
      default_weight_unit: new FormControl<string | null>(null),
      device: new FormGroup({
        baud_rate: new FormControl<number | null>(null),
        data_bits: new FormControl<number | null>(null),
        stop_bits: new FormControl<number | null>(null),
        parity: new FormControl<string | null>(null),
        protocol: new FormControl<string | null>(null),
      }),
    }),
    cash_register: new FormGroup({
      enabled: new FormControl<boolean | null>(null),
      require_session_for_sales: new FormControl<boolean | null>(null),
      allow_multiple_sessions_per_user: new FormControl<boolean | null>(null),
      auto_create_default_register: new FormControl<boolean | null>(null),
      require_closing_count: new FormControl<boolean | null>(null),
      track_non_cash_payments: new FormControl<boolean | null>(null),
      blind_close: new FormControl<boolean | null>(null),
      include_products_in_close: new FormControl<boolean | null>(null),
      reversals_detail_in_close: new FormControl<boolean | null>(null),
    }),
    barcode_scanner: new FormGroup({
      enabled: new FormControl<boolean | null>(null),
      variable_barcodes: new FormGroup({
        enabled: new FormControl<boolean | null>(null),
        formats: new FormControl<VariableBarcodeFormat[]>([]),
      }),
    }),
    customer_queue: new FormGroup({
      enabled: new FormControl<boolean | null>(null),
      queue_expiry_hours: new FormControl<number | null>(null),
      max_queue_size: new FormControl<number | null>(null),
      require_email: new FormControl<boolean | null>(null),
    }),
    tips: new FormGroup({
      enabled: new FormControl<boolean | null>(null),
      suggested_enabled: new FormControl<boolean | null>(null),
      suggested_type: new FormControl<'percentage' | 'fixed'>('percentage'),
      suggested_value: new FormControl<number | null>(null),
    }),
  });

  /** QUI-1224 — vista con la que abre el POS de esta tienda. */
  readonly layoutOptions: SelectorOption[] = [
    { value: 'graphic', label: 'POS gráfico (con fotos)' },
    { value: 'table', label: 'POS no gráfico (orden y tabla)' },
  ];

  tipTypeOptions: SelectorOption[] = [
    { value: 'percentage', label: 'Porcentaje' },
    { value: 'fixed', label: 'Monto fijo' },
  ];

  // Typed getters for FormControls
  get allowAnonymousSalesControl(): FormControl<boolean> {
    return this.form.get('allow_anonymous_sales') as FormControl<boolean>;
  }

  get allowAliasSalesControl(): FormControl<boolean> {
    return this.form.get('allow_alias_sales') as FormControl<boolean>;
  }

  get sellerCodeEnabledControl(): FormControl<boolean> {
    return this.form.get('seller_code_enabled') as FormControl<boolean>;
  }

  get sellerCodeRequiredControl(): FormControl<boolean> {
    return this.form.get('seller_code_required') as FormControl<boolean>;
  }

  get anonymousSalesAsDefaultControl(): FormControl<boolean> {
    return this.form.get('anonymous_sales_as_default') as FormControl<boolean>;
  }

  get showOnscreenKeypadControl(): FormControl<boolean> {
    return this.form.get('show_onscreen_keypad') as FormControl<boolean>;
  }

  get layoutModeControl(): FormControl<LayoutMode> {
    return this.form.get('layout_mode') as FormControl<LayoutMode>;
  }

  get barcodeScannerEnabledControl(): FormControl<boolean> {
    return this.form.get('barcode_scanner.enabled') as FormControl<boolean>;
  }

  get variableBarcodesEnabledControl(): FormControl<boolean> {
    return this.form.get(
      'barcode_scanner.variable_barcodes.enabled',
    ) as FormControl<boolean>;
  }

  get variableBarcodeFormatsControl(): FormControl<VariableBarcodeFormat[]> {
    return this.form.get(
      'barcode_scanner.variable_barcodes.formats',
    ) as FormControl<VariableBarcodeFormat[]>;
  }

  get autoPrintReceiptControl(): FormControl<boolean> {
    return this.form.get('auto_print_receipt') as FormControl<boolean>;
  }

  get allowPriceEditControl(): FormControl<boolean> {
    return this.form.get('allow_price_edit') as FormControl<boolean>;
  }

  get allowDiscountControl(): FormControl<boolean> {
    return this.form.get('allow_discount') as FormControl<boolean>;
  }

  get maxDiscountPercentageControl(): FormControl<number> {
    return this.form.get('max_discount_percentage') as FormControl<number>;
  }

  get allowRefundWithoutApprovalControl(): FormControl<boolean> {
    return this.form.get(
      'allow_refund_without_approval',
    ) as FormControl<boolean>;
  }

  get enableScheduleValidationControl(): FormControl<boolean> {
    return this.form.get('enable_schedule_validation') as FormControl<boolean>;
  }

  get scheduleModeControl(): FormControl<'continuous' | 'custom'> {
    return this.form.get('schedule_mode') as FormControl<'continuous' | 'custom'>;
  }

  get scaleEnabledControl(): FormControl<boolean> {
    return this.form.get('scale.enabled') as FormControl<boolean>;
  }

  get allowManualWeightEntryControl(): FormControl<boolean> {
    return this.form.get(
      'scale.allow_manual_weight_entry',
    ) as FormControl<boolean>;
  }

  get defaultWeightUnitControl(): FormControl<string> {
    return this.form.get('scale.default_weight_unit') as FormControl<string>;
  }

  get baudRateControl(): FormControl<number> {
    return this.form.get('scale.device.baud_rate') as FormControl<number>;
  }

  get protocolControl(): FormControl<string> {
    return this.form.get('scale.device.protocol') as FormControl<string>;
  }

  // Cash Register getters
  get cashRegisterEnabledControl(): FormControl<boolean> {
    return this.form.get('cash_register.enabled') as FormControl<boolean>;
  }

  get requireSessionForSalesControl(): FormControl<boolean> {
    return this.form.get(
      'cash_register.require_session_for_sales',
    ) as FormControl<boolean>;
  }

  get allowMultipleSessionsControl(): FormControl<boolean> {
    return this.form.get(
      'cash_register.allow_multiple_sessions_per_user',
    ) as FormControl<boolean>;
  }

  get autoCreateDefaultRegisterControl(): FormControl<boolean> {
    return this.form.get(
      'cash_register.auto_create_default_register',
    ) as FormControl<boolean>;
  }

  get requireClosingCountControl(): FormControl<boolean> {
    return this.form.get(
      'cash_register.require_closing_count',
    ) as FormControl<boolean>;
  }

  get trackNonCashPaymentsControl(): FormControl<boolean> {
    return this.form.get(
      'cash_register.track_non_cash_payments',
    ) as FormControl<boolean>;
  }

  get blindCloseControl(): FormControl<boolean> {
    return this.form.get('cash_register.blind_close') as FormControl<boolean>;
  }

  get includeProductsInCloseControl(): FormControl<boolean> {
    return this.form.get(
      'cash_register.include_products_in_close',
    ) as FormControl<boolean>;
  }

  get reversalsDetailInCloseControl(): FormControl<boolean> {
    return this.form.get(
      'cash_register.reversals_detail_in_close',
    ) as FormControl<boolean>;
  }

  // Customer Queue getters
  get customerQueueEnabledControl(): FormControl<boolean> {
    return this.form.get('customer_queue.enabled') as FormControl<boolean>;
  }

  get queueExpiryHoursControl(): FormControl<number> {
    return this.form.get(
      'customer_queue.queue_expiry_hours',
    ) as FormControl<number>;
  }

  get maxQueueSizeControl(): FormControl<number> {
    return this.form.get(
      'customer_queue.max_queue_size',
    ) as FormControl<number>;
  }

  get requireEmailControl(): FormControl<boolean> {
    return this.form.get(
      'customer_queue.require_email',
    ) as FormControl<boolean>;
  }

  // Tips getters
  get tipsEnabledControl(): FormControl<boolean> {
    return this.form.get('tips.enabled') as FormControl<boolean>;
  }

  get tipsSuggestedEnabledControl(): FormControl<boolean> {
    return this.form.get('tips.suggested_enabled') as FormControl<boolean>;
  }

  get tipsSuggestedTypeControl(): FormControl<'percentage' | 'fixed'> {
    return this.form.get('tips.suggested_type') as FormControl<
      'percentage' | 'fixed'
    >;
  }

  get tipsSuggestedValueControl(): FormControl<number> {
    return this.form.get('tips.suggested_value') as FormControl<number>;
  }

  get isWebSerialSupported(): boolean {
    return this.scaleService.isWebSerialSupported();
  }

  testingConnection = false;

  async testScaleConnection(): Promise<void> {
    this.testingConnection = true;
    const deviceGroup = this.form.get('scale.device') as FormGroup;
    this.scaleService.configure(deviceGroup.value);

    const connected = await this.scaleService.connect();
    this.testingConnection = false;

    if (connected) {
      this.toastService.success('Báscula conectada correctamente');
      setTimeout(() => this.scaleService.disconnect(), 3000);
    } else {
      this.toastService.warning('No se pudo conectar a la báscula');
    }
  }

  private wireDone = false;

  ngOnInit() {
    // Defer wiring until data is loaded so dependent controls don't react to
    // null bootstrap values. `settings()` cuenta como dato cargado: hay
    // consumidores que nunca pasan `settingsLoaded` y sin esa salida los
    // controles dependientes jamás se enlazaban.
    effect(() => {
      if ((this.settingsLoaded() || !!this.settings()) && !this.wireDone) {
        this.wireDone = true;
        this.wireDependentControls();
      }
    }, { injector: this.injector });
  }

  private injector = inject(Injector);

  private readonly dependentLinks = (): Array<[FormControl<boolean>, FormControl[]]> => [
    [this.allowAnonymousSalesControl, [this.anonymousSalesAsDefaultControl]],
    [this.sellerCodeEnabledControl, [this.sellerCodeRequiredControl]],
    [this.scaleEnabledControl, [this.allowManualWeightEntryControl]],
    [
      this.cashRegisterEnabledControl,
      [
        this.requireSessionForSalesControl,
        this.requireClosingCountControl,
        this.trackNonCashPaymentsControl,
        this.blindCloseControl,
        this.includeProductsInCloseControl,
        this.allowMultipleSessionsControl,
        this.autoCreateDefaultRegisterControl,
      ],
    ],
    [this.customerQueueEnabledControl, [this.requireEmailControl]],
  ];

  private applyDependents(enabled: boolean | null, dependents: FormControl[]) {
    for (const dep of dependents) {
      if (enabled) dep.enable({ emitEvent: false });
      else dep.disable({ emitEvent: false });
    }
  }

  private syncDependentControlsState() {
    for (const [master, dependents] of this.dependentLinks()) {
      this.applyDependents(master.value, dependents);
    }
    this.cashRegisterEnabled.set(!!this.cashRegisterEnabledControl.value);
  }

  private wireDependentControls() {
    this.cashRegisterEnabled.set(!!this.cashRegisterEnabledControl.value);
    this.cashRegisterEnabledControl.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((enabled) => this.cashRegisterEnabled.set(!!enabled));
    for (const [master, dependents] of this.dependentLinks()) {
      this.applyDependents(master.value, dependents);
      master.valueChanges
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe((enabled) => this.applyDependents(enabled, dependents));
    }
  }

  getDefaultBusinessHours(): Record<string, BusinessHours> {
    return {
      monday: { open: '09:00', close: '19:00' },
      tuesday: { open: '09:00', close: '19:00' },
      wednesday: { open: '09:00', close: '19:00' },
      thursday: { open: '09:00', close: '19:00' },
      friday: { open: '09:00', close: '19:00' },
      saturday: { open: '09:00', close: '14:00' },
      sunday: { open: 'closed', close: 'closed' },
    };
  }

  private syncVariableBarcodeMirrors(): void {
    this.scaleOn.set(!!this.scaleEnabledControl.value);
    this.barcodeScannerOn.set(!!this.barcodeScannerEnabledControl.value);
    this.variableBarcodesOn.set(!!this.variableBarcodesEnabledControl.value);
    this.variableBarcodeFormats.set(this.variableBarcodeFormatsControl.value ?? []);
  }

  openVariableBarcodeFormats(): void {
    this.variableBarcodeFormats.set(this.variableBarcodeFormatsControl.value ?? []);
    this.variableBarcodesModalOpen.set(true);
  }

  onVariableBarcodeFormatsSaved(formats: VariableBarcodeFormat[]): void {
    this.variableBarcodeFormatsControl.setValue(formats);
    this.variableBarcodeFormats.set(formats);
    this.onFieldChange();
  }

  onFieldChange() {
    this.syncVariableBarcodeMirrors();
    if (this.form.valid) {
      this.settingsChange.emit(this.form.getRawValue());
    }
  }

  /** QUI-560 — true mientras se consulta si hay sesiones de caja abiertas. */
  readonly checkingOpenSessions = signal(false);

  /**
   * QUI-560 — preflight del apagado de la caja registradora.
   *
   * El backend es la autoridad (rechaza con `CASH_REGISTER_DISABLE_001`); esto
   * es una capa de cortesía para que el usuario no descubra el bloqueo recién
   * al pulsar "Guardar", con el resto del formulario ya modificado.
   *
   * No contradice la regla de caja no-restrictiva: no se bloquea la navegación
   * ni la entrada al módulo, se interviene en el instante exacto de la acción
   * destructiva. Encender la caja nunca pide nada.
   */
  onCashRegisterEnabledChange(): void {
    if (this.cashRegisterEnabledControl.value !== false) {
      this.onFieldChange();
      return;
    }

    this.checkingOpenSessions.set(true);
    this.cashRegisterService
      .getSessionHistory({ status: 'open', limit: 100 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          this.checkingOpenSessions.set(false);
          if (!data.length) {
            this.onFieldChange();
            return;
          }
          this.revertCashRegisterToggle();
          void this.warnOpenSessions(data);
        },
        error: () => {
          // Si no se puede verificar, se deja pasar: el guard de backend
          // rechaza igual y con el mensaje correcto. Fallar cerrado aquí
          // bloquearía un apagado legítimo por una caída del listado.
          this.checkingOpenSessions.set(false);
          this.onFieldChange();
        },
      });
  }

  /**
   * Devuelve el toggle a `true` sin re-disparar el preflight, y resincroniza
   * los controles dependientes (que `valueChanges` ya había deshabilitado
   * cuando el usuario apagó el switch).
   */
  private revertCashRegisterToggle(): void {
    this.cashRegisterEnabledControl.setValue(true, { emitEvent: false });
    this.syncDependentControlsState();
  }

  private async warnOpenSessions(
    sessions: { register?: { name?: string } | null }[],
  ): Promise<void> {
    const names = [
      ...new Set(
        sessions.map((s) => s.register?.name).filter((n): n is string => !!n),
      ),
    ];
    const plural = sessions.length === 1 ? 'sesión abierta' : 'sesiones abiertas';

    const goToRegisters = await this.dialogService.confirm({
      title: 'Hay caja abierta',
      message:
        `No se puede deshabilitar la caja registradora: la tienda tiene ` +
        `${sessions.length} ${plural}` +
        `${names.length ? ` en ${names.join(', ')}` : ''}. ` +
        `Ciérralas con su conteo antes de apagar el módulo.`,
      confirmText: 'Ir a Cajas',
      cancelText: 'Entendido',
    });

    if (goToRegisters) {
      void this.router.navigate(['/admin/cash-registers']);
    }
  }

  onBusinessHoursChange() {
    if (this.form.valid) {
      this.settingsChange.emit(this.form.getRawValue());
    }
  }

  /** Agenda → Configuración → Horario: the same store schedule, editable there. */
  readonly agendaHoursRoute = AGENDA_ROUTE;
  readonly agendaHoursParams = agendaQueryParams('configuracion', 'horario');

  /**
   * The store schedule edited with the shared weekly editor (same component as
   * Agenda → Horario de la tienda). Writes `business_hours` and `schedule_mode`
   * like the API does; a week with problems stays in the editor (shown inline)
   * and is not written to the form.
   */
  readonly hoursWeek = signal<WeekHoursDay[]>([]);
  readonly scheduleSummary = computed(() => summarizeWeek(this.hoursWeek()));

  private syncHoursWeek(): void {
    this.hoursWeek.set(
      weekFromPosHours(this.form.get('business_hours')?.value, this.scheduleModeControl.value),
    );
  }

  onHoursWeekChange(week: WeekHoursDay[]): void {
    this.hoursWeek.set(week);
    if (validateWeek(week).count > 0) return;
    const next = weekToPosHours(week, this.scheduleModeControl.value);
    this.form.get('business_hours')?.setValue(next.business_hours, { emitEvent: false });
    this.scheduleModeControl.setValue(next.schedule_mode, { emitEvent: false });
    this.onBusinessHoursChange();
  }
}
