import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { merge } from 'rxjs';
import { scan } from 'rxjs/operators';
import {
  FormArray,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';

import { CurrencyFormatService } from '../../../../../../../../shared/pipes/currency/currency.pipe';
import { CurrencyPipe } from '../../../../../../../../shared/pipes/currency/currency.pipe';
import { StoreSettingsFacade } from '../../../../../../../../core/store/store-settings/store-settings.facade';
import { InputComponent } from '../../../../../../../../shared/components/input/input.component';
import { InputButtonsComponent } from '../../../../../../../../shared/components/input-buttons/input-buttons.component';
import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import { toLocalDateString } from '../../../../../../../../shared/utils/date.util';
import { PopCartState } from '../../../interfaces/pop-cart.interface';
import { creditDueDate } from '../../../utils/payment-terms.util';
// F-225 (ADR-16): mismo kernel de dinero que `pos-cart.service.ts` — ver
// `apps/frontend/tsconfig.app.json` (`paths`). `Math.abs(a - b) <= 0.01`
// tolera EXACTAMENTE 1 centavo; la traducción fiel es
// `!differsByAtLeastCents(a, b, 2)`, no el umbral por defecto (1).
import { differsByAtLeastCents } from '@money-kernel/money-compare';

export type PopPaymentMode = 'immediate' | 'partial' | 'deferred' | 'installments';

/**
 * Plan de pago emitido al padre (misma forma que el `paymentPlan` signal del
 * pop.component.ts). Viaja en el payload de creación; el backend valida que las
 * cuotas cierren el saldo y la matriz anti-doble-registro vive en
 * `attachPaymentPlan` del padre.
 */
export interface PopPaymentPlan {
  payment_plan: PopPaymentMode;
  down_payment_amount: number;
  payment_due_date?: string;
  payment_installments: Array<{ scheduled_date: string; amount: number }>;
}

/** Helpers extraídos a `payment-validators.ts` para reuso entre el wizard POP y otros modales. */
import { minDateValidator, maxValueValidator, round2 } from './payment-validators';

export const POP_PAYMENT_MODES: Array<{
  value: PopPaymentMode;
  label: string;
  hint: string;
}> = [
  { value: 'immediate', label: 'Pago inmediato', hint: 'Se paga completa ahora' },
  { value: 'partial', label: 'Abono parcial', hint: 'Se paga una parte, el resto queda debiendo' },
  { value: 'deferred', label: 'Pago diferido', hint: 'No se paga ahora; una sola fecha' },
  { value: 'installments', label: 'Crédito con cuotas', hint: 'No se paga ahora; calendario' },
];

/** Opciones para app-input-buttons (misma lista, sin hint que el modal viejo). */
export const POP_PAYMENT_MODE_OPTIONS = POP_PAYMENT_MODES.map((m) => ({
  value: m.value,
  label: m.label,
}));

/**
 * Paso Pago del wizard POP (QUI-647).
 *
 * Reactive forms OBLIGATORIO (no ngModel): `focusFirstInvalid` del shell
 * depende de `.ng-invalid` que el formulario reactivo aplica a los controles.
 * Reglas por modo:
 *  - immediate: sin montos.
 *  - partial: `down_payment_amount` > 0 y ≤ total (tope en vivo); opcional
 *    `payment_due_date` del saldo ≥ hoy (date-only, timezone tienda).
 *  - deferred: `payment_due_date` requerida y ≥ hoy (date-only, timezone tienda).
 *  - installments: ≥ 1 cuota, fecha ≥ hoy, monto ≥ 0.01 y SUMA == (total − abono)
 *    con indicador de cuadre en vivo.
 *
 * Zoneless: el puente `statusChanges → toSignal` (patrón address-form-fields)
 * hace que las computeds que leen el formulario se re-evalúen sin NgZone.
 */
@Component({
  selector: 'app-pop-payment-step',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    InputComponent,
    InputButtonsComponent,
    IconComponent,
    CurrencyPipe,
  ],
  templateUrl: './pop-payment-step.component.html',
  styleUrl: './pop-payment-step.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PopPaymentStepComponent {
  readonly cartState = input<PopCartState | null>(null);

  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly currencyService = inject(CurrencyFormatService);

  // ── Total de la orden (fuente de los topes y del cuadre) ────────────────
  readonly orderTotal = computed<number>(() =>
    round2(Number(this.cartState()?.summary?.total ?? 0)),
  );

  // ── Formulario reactivo ─────────────────────────────────────────────────
  readonly form = new FormGroup({
    mode: new FormControl<PopPaymentMode>('immediate', { nonNullable: true }),
    downPayment: new FormControl<number | null>(null),
    dueDate: new FormControl<string>(''),
    installments: new FormArray<FormGroup>([]),
  });

  /**
   * Tick monotónico alimentado por `form.valueChanges` y por el FormArray de
   * cuotas (vive dentro del FormGroup pero su `valueChanges` también lo cubre
   * el merge). `scan` garantiza un valor distinto por emisión, así que
   * `Object.is` no anula la invalidación en zoneless — el `mode` no tiene
   * validadores, por lo que `statusChanges` deduplica `'VALID' → 'VALID'` y
   * deja congeladas las computeds que aquí declaran su dependencia (ver
   * `vendix-zoneless-signals`: puentea `valueChanges`, nunca `statusChanges`).
   */
  private readonly formTick = toSignal(
    merge(this.form.valueChanges, this.form.controls.installments.valueChanges).pipe(
      scan((n) => n + 1, 0),
    ),
    { initialValue: 0 },
  );

  // ── Fecha mínima (date-only, timezone de la tienda) ──────────────────────
  readonly todayISO = computed<string>(() => this.dateISOFromInstant(new Date()));

  private dateISOFromInstant(instant: Date): string {
    const tz = this.storeSettings.settings()?.general?.timezone || 'America/Bogota';
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(instant);
  }

  /** Vencimiento según las «Condiciones de pago» de la compra (15, 30, 60 o 90 días). */
  private readonly termsDueDate = computed<string | null>(() => {
    const state = this.cartState();
    const today = this.todayISO();
    const orderDate = state?.orderDate ? toLocalDateString(state.orderDate) : today;
    return creditDueDate(state?.paymentTerms, orderDate, today);
  });

  // ── Estado derivado (reactive vía formTick) ──────────────────────────────
  readonly installmentGroups = computed<FormGroup[]>(() => {
    this.formTick();
    return this.form.controls.installments.controls as FormGroup[];
  });

  readonly downPaymentAmount = computed<number>(() => {
    this.formTick();
    return Number(this.form.controls.downPayment.value ?? 0);
  });

  /**
   * Lo que queda debiendo tras el abono: lo que las cuotas deben cubrir.
   * El abono solo aplica en modo `partial`; en los demás modos lo que se debe
   * es el total (0 abonado hoy). Evita que un abono residual de un cambio de
   * modo previo contamine el cuadre de cuotas o el plan.
   */
  readonly pendingBalance = computed<number>(() => {
    this.formTick();
    const mode = this.form.controls.mode.value;
    const down = mode === 'partial' ? Number(this.form.controls.downPayment.value ?? 0) : 0;
    return round2(this.orderTotal() - down);
  });

  readonly installmentsTotal = computed<number>(() => {
    this.formTick();
    return round2(
      this.installmentGroups().reduce(
        (sum, g) => sum + Number(g.controls['amount'].value ?? 0),
        0,
      ),
    );
  });

  readonly installmentsBalanced = computed<boolean>(
    () => !differsByAtLeastCents(this.installmentsTotal(), this.pendingBalance(), 2),
  );

  /** Plan emitido al shell/padre, vigente en cada cambio del formulario. */
  readonly plan = computed<PopPaymentPlan>(() => {
    this.formTick();
    const paymentMode = this.form.controls.mode.value;
    return {
      payment_plan: paymentMode,
      // El abono SOLO aplica en `partial`; en immediate/diferido/cuotas el plan
      // no lleva pago de hoy (un abono residual de otro modo duplicaría el pago).
      down_payment_amount:
        paymentMode === 'partial' ? this.downPaymentAmount() : 0,
      // Solo vence lo que queda debiendo en una fecha: el pago inmediato no
      // deja saldo y con cuotas mandan sus fechas.
      payment_due_date:
        paymentMode === 'deferred' || paymentMode === 'partial'
          ? this.form.controls.dueDate.value || undefined
          : undefined,
      payment_installments:
        paymentMode === 'installments'
          ? this.installmentGroups().map((g) => ({
              scheduled_date: g.controls['scheduled_date'].value as string,
              amount: Number(g.controls['amount'].value ?? 0),
            }))
          : [],
    };
  });

  /** Validez del paso: bloquea "Siguiente" cuando el modo elegido no cierra. */
  readonly isValid = computed<boolean>(() => {
    this.formTick();
    const paymentMode = this.form.controls.mode.value;
    if (paymentMode === 'partial') {
      const value = this.downPaymentAmount();
      return this.form.controls.downPayment.valid && value > 0 && value <= this.orderTotal();
    }
    if (paymentMode === 'deferred') {
      return this.form.controls.dueDate.valid && !!this.form.controls.dueDate.value;
    }
    if (paymentMode === 'installments') {
      const arr = this.form.controls.installments;
      return arr.length >= 1 && arr.valid && this.installmentsBalanced();
    }
    return true; // immediate
  });

  // ── Controles del generador de cuotas ────────────────────────────────────
  readonly installmentCount = signal(2);
  readonly installmentEveryDays = signal(30);

  readonly modeOptions = POP_PAYMENT_MODE_OPTIONS;

  constructor() {
    // La moneda debe estar cargada para el | currency del template.
    this.currencyService.loadCurrency();

    // QUI-1224 — una compra a crédito abre en «Pago diferido» con su fecha. Es
    // una propuesta: lo que el operador ya tocó en este paso no se cambia.
    effect(() => {
      const dueDate = this.termsDueDate();
      if (!dueDate) return;
      untracked(() => {
        if (this.form.dirty) return;
        this.form.controls.dueDate.setValue(dueDate);
        this.onModeChange('deferred');
      });
    });
  }

  /** Cambio de modo desde app-input-buttons (CVA ya escribió el control). */
  onModeChange(value: string): void {
    const mode = value as PopPaymentMode;
    this.form.controls.mode.setValue(mode);
    this.applyModeValidators(mode);
    if (mode === 'installments' && this.form.controls.installments.length === 0) {
      this.generateInstallments();
    }
  }

  private applyModeValidators(mode: PopPaymentMode): void {
    const down = this.form.controls.downPayment;
    const due = this.form.controls.dueDate;
    down.clearValidators();
    due.clearValidators();
    if (mode === 'partial') {
      down.setValidators([
        Validators.required,
        Validators.min(0.01),
        maxValueValidator(() => this.orderTotal()),
      ]);
      // QUI-647 — fecha del saldo OPCIONAL: sin `Validators.required`, pero si
      // el operador la elige debe ser hoy o futura (date-only, timezone tienda).
      due.setValidators([minDateValidator(() => this.todayISO())]);
    } else if (mode === 'deferred') {
      due.setValidators([Validators.required, minDateValidator(() => this.todayISO())]);
    }
    // Recompute el estado completo con evento: el puente formTick debe ver el
    // nuevo set de validadores, no el previo al cambio de modo.
    this.form.updateValueAndValidity();
  }

  /**
   * Genera N cuotas cada X días repartiendo el saldo (residuo en la última para
   * que la suma cuadre exacto). Fechas en la timezone de la tienda (no UTC).
   * Devuelve `false` si no pudo generar (fechas fuera de rango) y el plan
   * anterior queda intacto.
   */
  generateInstallments(): boolean {
    const count = Math.max(1, Math.trunc(this.installmentCount()));
    const everyDays = Math.max(1, Math.trunc(this.installmentEveryDays()));
    const balance = this.pendingBalance();
    const base = round2(balance / count);
    const start = Date.now();
    const dateAt = (i: number) => new Date(start + everyDays * (i + 1) * 86_400_000);
    // Guarda técnica antes de materializar nada: la última fecha es la mayor.
    // Fuera del rango de `Date` (p. ej. `1e8` días) formatearla lanza
    // RangeError; más allá del año 9999 sale un año de 5+ cifras que el
    // validador (compara cadenas) aceptaría. Se conserva el plan anterior.
    if (!this.isSupportedDate(dateAt(count - 1))) return false;
    const dates = Array.from({ length: count }, (_, i) => dateAt(i));
    const arr = this.form.controls.installments;
    arr.clear();
    let assigned = 0;
    dates.forEach((date, i) => {
      const amount = i === count - 1 ? round2(balance - assigned) : base;
      assigned += base;
      arr.push(this.createInstallmentGroup(this.dateISOFromInstant(date), amount));
    });
    this.form.updateValueAndValidity();
    return true;
  }

  /** Botón «Generar»: wrapper `void` para no devolver un boolean al listener. */
  onGenerateClick(): void {
    this.generateInstallments();
  }

  private isSupportedDate(date: Date): boolean {
    return (
      !Number.isNaN(date.getTime()) &&
      /^\d{4}-\d{2}-\d{2}$/.test(this.dateISOFromInstant(date))
    );
  }

  addInstallmentRow(): void {
    this.form.controls.installments.push(this.createInstallmentGroup());
    this.form.updateValueAndValidity();
  }

  removeInstallment(index: number): void {
    this.form.controls.installments.removeAt(index);
    this.form.updateValueAndValidity();
  }

  private createInstallmentGroup(
    date = '',
    amount: number | null = null,
  ): FormGroup {
    return new FormGroup({
      scheduled_date: new FormControl<string>(date, [
        Validators.required,
        minDateValidator(() => this.todayISO()),
      ]),
      amount: new FormControl<number | null>(amount, [
        Validators.required,
        Validators.min(0.01),
      ]),
    });
  }

  /**
   * QUI-713 — al confirmar el valor de CUOTAS / CADA (DÍAS) (evento `change`:
   * blur o spinner; y Enter, que llama a este mismo handler sin quitar el foco)
   * se recalcula la plantilla. "Generar" sigue siendo el reset explícito.
   *
   * No se normaliza en `(input)`: hacerlo reescribía el campo mientras el
   * operador lo borraba (Backspace → "1" → teclear 4 → "14"). Al confirmar, un
   * valor vacío o no numérico conserva el anterior, los decimales se truncan,
   * el mínimo es 1 y el input se reescribe con el valor realmente usado.
   *
   * Vacío o no numérico no es una confirmación: el campo vuelve al valor
   * anterior y no se regenera nada (aunque CUOTAS no coincida con las filas
   * agregadas o quitadas a mano).
   *
   * Se regenera solo si hace falta: CUOTAS cuando no coincide con el número de
   * filas; CADA (DÍAS) cuando cambió o aún no hay filas. Así se conservan las
   * cuotas editadas a mano y el `change` que sigue a un Enter es un no-op. Si la
   * generación falla (fechas fuera de rango), campo y valor vuelven al anterior
   * para que el campo nunca muestre un valor que el plan no usa.
   */
  onInstallmentParamsChange(event: Event, field: 'count' | 'everyDays'): void {
    const target = this.installmentParamSignal(field);
    const input = event.target as HTMLInputElement;
    const prev = target();
    const next = this.parseInstallmentParam(input.value);
    if (next === null) {
      input.value = String(prev);
      return;
    }
    target.set(next);
    input.value = String(next);
    if (this.form.controls.mode.value !== 'installments') return;
    const rows = this.form.controls.installments.length;
    const needsRegen =
      field === 'count' ? next !== rows : next !== prev || rows === 0;
    if (needsRegen && !this.generateInstallments()) {
      target.set(prev);
      input.value = String(prev);
    }
  }

  private installmentParamSignal(field: 'count' | 'everyDays') {
    return field === 'count' ? this.installmentCount : this.installmentEveryDays;
  }

  /** `null` = vacío o no numérico (sin confirmación). */
  private parseInstallmentParam(raw: string): number | null {
    if (raw == null || String(raw).trim() === '') return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    return Math.max(1, Math.trunc(n));
  }

  /** Accesores tipados para el template (strictTemplates: `controls[...]` es AbstractControl). */
  installmentDateControl(group: FormGroup): FormControl<string> {
    return group.controls['scheduled_date'] as FormControl<string>;
  }

  installmentAmountControl(group: FormGroup): FormControl<number | null> {
    return group.controls['amount'] as FormControl<number | null>;
  }

  /** Marca todo como tocado y devuelve si el paso es válido (gate del shell). */
  validate(): boolean {
    this.form.markAllAsTouched();
    return this.isValid();
  }
}