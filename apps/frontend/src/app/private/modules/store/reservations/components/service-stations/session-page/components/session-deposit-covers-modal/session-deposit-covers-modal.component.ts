import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  ModalComponent,
  SelectorComponent,
  SelectorOption,
  SpinnerComponent,
  ToastService,
} from '../../../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../../../shared/pipes/currency/currency.pipe';
import { extractApiErrorMessage } from '../../../../../../../../../core/utils/api-error-handler';
import { PaymentMethodsService } from '../../../../../../settings/payments/services/payment-methods.service';
import { PaymentMethodState } from '../../../../../../settings/payments/interfaces/payment-methods.interface';
import {
  LeftoverAction,
  ServiceStationsService,
  SessionSettlementOpen,
  SessionSettlementPreview,
} from '../../../service-stations.service';
import {
  DepositMethodChoice,
  defaultDepositMethod,
  newDepositRequestId,
  storePaymentMethodRows,
  toDepositMethodChoices,
  toDepositMethodOptions,
} from '../../../open-session-deposit/deposit-payment-methods.util';

/**
 * "El anticipo cubre toda la cuenta" (S4): replaces the payment modal when `prepare-charge` says the
 * deposit pays everything. It never closes on its own (P2-2): the cashier either keeps the session
 * open («Seguir con la atención») or explicitly chooses «Liquidar y cerrar» and confirms it.
 */
@Component({
  selector: 'app-session-deposit-covers-modal',
  standalone: true,
  imports: [FormsModule, CurrencyPipe, ButtonComponent, ModalComponent, SelectorComponent, SpinnerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="El anticipo cubre toda la cuenta"
      [subtitle]="stationName()"
      size="md"
    >
      @if (loading()) {
        <div class="py-8 flex justify-center"><app-spinner size="md" /></div>
      } @else if (error(); as message) {
        <p class="text-sm text-[var(--color-error)]">{{ message }}</p>
      } @else {
        <div class="space-y-3">
          <p class="text-sm text-[var(--color-text-primary)]">
            El anticipo recibido alcanza para pagar la cuenta: no hay nada por cobrar.
          </p>
          <p class="text-xs text-[var(--color-text-secondary)]">
            La atención sigue abierta. Si el cliente continúa, sigue con la atención y el anticipo cubrirá los
            próximos consumos. Liquida y cierra solo cuando el cliente termina.
          </p>
          <p class="text-sm text-[var(--color-text-primary)]">
            Sobrante del anticipo: <strong class="font-mono">{{ leftover() | currency }}</strong>
          </p>

          @if (isMinimumSpend() && leftover() > 0) {
            <p class="text-xs text-[var(--color-text-secondary)]">
              El sobrante se factura como Gastos de reserva.
            </p>
          }

          @if (choosesLeftover()) {
            <app-selector
              label="¿Qué pasa con el sobrante?"
              [options]="leftoverOptions()"
              [ngModel]="leftoverAction()"
              (ngModelChange)="onLeftoverAction($event)"
            />
            @if (leftoverAction() === 'refund') {
              <app-selector
                label="Medio de devolución"
                [options]="methodOptions()"
                [ngModel]="methodId()"
                (ngModelChange)="methodId.set(+$event || null)"
                [helpText]="loadingMethods() ? 'Cargando medios de pago…' : ''"
                placeholder="Selecciona el medio"
              />
            }
          }
        </div>
      }

      @if (confirming()) {
        <div class="mt-3 p-3 rounded-lg border border-[var(--color-warning)] bg-[var(--color-surface)]">
          <p class="text-sm font-semibold text-[var(--color-text-primary)]">¿Liquidar el anticipo y cerrar la atención?</p>
          <p class="text-xs text-[var(--color-text-secondary)] mt-1">
            La atención termina ahora y el sobrante se aplica como elegiste. Ya no se podrán agregar consumos.
          </p>
        </div>
      }

      <div slot="footer" class="flex flex-wrap items-center justify-end gap-2.5">
        @if (confirming()) {
          <app-button variant="outline" [disabled]="submitting()" (clicked)="confirming.set(false)">No, volver</app-button>
          <app-button variant="primary" [loading]="submitting()" (clicked)="confirm()">Sí, liquidar y cerrar</app-button>
        } @else {
          <app-button variant="outline" [disabled]="submitting()" (clicked)="isOpen.set(false)">Seguir con la atención</app-button>
          <app-button variant="primary" [disabled]="loading() || !!error()" (clicked)="askConfirm()">
            Liquidar y cerrar
          </app-button>
        }
      </div>
    </app-modal>
  `,
})
export class SessionDepositCoversModalComponent {
  private readonly api = inject(ServiceStationsService);
  private readonly paymentMethodsApi = inject(PaymentMethodsService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model<boolean>(false);
  readonly sessionId = input.required<number>();
  readonly stationName = input('');
  /** Fires once the deposit was settled and the session closed. */
  readonly closed = output<void>();

  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly submitting = signal(false);
  /** Second step of «Liquidar y cerrar»: nothing is settled or closed until the cashier confirms. */
  readonly confirming = signal(false);
  private readonly preview = signal<SessionSettlementPreview | null>(null);
  readonly leftoverAction = signal<LeftoverAction>('credit');
  readonly methodId = signal<number | null>(null);
  readonly loadingMethods = signal(false);
  private readonly choices = signal<DepositMethodChoice[]>([]);
  readonly methodOptions = computed<SelectorOption[]>(() => toDepositMethodOptions(this.choices()));
  private requestId = newDepositRequestId();

  private readonly openPreview = computed<SessionSettlementOpen | null>(() => {
    const value = this.preview();
    return value && !value.already_settled ? value : null;
  });
  readonly leftover = computed(() => Number(this.openPreview()?.leftover) || 0);
  readonly isMinimumSpend = computed(() => this.openPreview()?.leftover_policy === 'minimum_spend');
  private readonly leftoverActions = computed<LeftoverAction[]>(() => this.openPreview()?.leftover_actions ?? []);
  /** The cashier decides only when there is a leftover and the backend offers an action for it. */
  readonly choosesLeftover = computed(() => this.leftover() > 0 && this.leftoverActions().length > 0);
  readonly leftoverOptions = computed<SelectorOption[]>(() =>
    this.leftoverActions().map((action) =>
      action === 'credit' ? { value: 'credit', label: 'Dejar como saldo a favor' } : { value: 'refund', label: 'Devolver' },
    ),
  );

  constructor() {
    effect(() => {
      if (this.isOpen()) untracked(() => this.open());
    });
  }

  onLeftoverAction(raw: unknown): void {
    const action: LeftoverAction = raw === 'refund' ? 'refund' : 'credit';
    this.leftoverAction.set(action);
    if (action === 'refund') this.loadMethods();
  }

  askConfirm(): void {
    if (this.loading() || this.error() || !this.preview()) return;
    const refund = this.choosesLeftover() && this.leftoverAction() === 'refund';
    if (refund && !this.choices().some((c) => c.id === this.methodId())) {
      this.toast.error('Selecciona el medio con el que se devuelve el sobrante.');
      return;
    }
    this.confirming.set(true);
  }

  confirm(): void {
    const preview = this.preview();
    if (this.submitting() || !preview || !this.confirming()) return;
    // Already settled (a previous attempt settled but the close failed): only the close is left.
    if (preview.already_settled) {
      this.submitting.set(true);
      this.closeSession();
      return;
    }
    const refund = this.choosesLeftover() && this.leftoverAction() === 'refund';
    const choice = this.choices().find((c) => c.id === this.methodId());
    if (refund && !choice) {
      this.toast.error('Selecciona el medio con el que se devuelve el sobrante.');
      return;
    }
    this.submitting.set(true);
    this.api
      .settleDeposit(this.sessionId(), {
        ...(this.choosesLeftover() ? { leftover_action: this.leftoverAction() } : {}),
        ...(refund && choice ? { refund_method: choice.type, store_payment_method_id: choice.id } : {}),
        request_id: this.requestId,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => this.closeSession(),
        error: (error: unknown) => {
          this.submitting.set(false);
          this.toast.error(extractApiErrorMessage(error) || 'No fue posible liquidar el anticipo.');
        },
      });
  }

  /** The settle call is idempotent (same request id), so a failed close can be retried with the same click. */
  private closeSession(): void {
    this.api
      .closeSession(this.sessionId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.submitting.set(false);
          this.confirming.set(false);
          this.isOpen.set(false);
          this.closed.emit();
        },
        error: (error: unknown) => {
          this.submitting.set(false);
          this.toast.error(extractApiErrorMessage(error) || 'No fue posible finalizar la atención.');
        },
      });
  }

  private open(): void {
    this.requestId = newDepositRequestId();
    this.preview.set(null);
    this.confirming.set(false);
    this.error.set(null);
    this.leftoverAction.set('credit');
    this.methodId.set(null);
    this.loading.set(true);
    this.api
      .getSettlement(this.sessionId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (preview) => {
          this.preview.set(preview);
          if (!preview.already_settled) {
            const actions = preview.leftover_actions ?? [];
            this.leftoverAction.set(actions.includes('credit') || !actions.length ? 'credit' : actions[0]);
          }
          this.loading.set(false);
        },
        error: (error: unknown) => {
          this.loading.set(false);
          this.error.set(extractApiErrorMessage(error) || 'No fue posible calcular la liquidación.');
        },
      });
  }

  private loadMethods(): void {
    if (this.choices().length || this.loadingMethods()) return;
    this.loadingMethods.set(true);
    this.paymentMethodsApi
      .getStorePaymentMethods({ state: PaymentMethodState.ENABLED, limit: 50 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const choices = toDepositMethodChoices(storePaymentMethodRows(res));
          this.choices.set(choices);
          if (this.methodId() == null) this.methodId.set(defaultDepositMethod(choices)?.id ?? null);
          this.loadingMethods.set(false);
        },
        error: () => {
          this.choices.set([]);
          this.loadingMethods.set(false);
        },
      });
  }
}
