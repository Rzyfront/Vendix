import {
  Component,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  SelectorOption,
  ToastService,
} from '../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { CrmInboxService } from '../crm-inbox.service';
import { CrmConversation, CrmMessage, CrmPayableOrder } from '../crm-inbox.interface';
import { newClientRequestId } from '../crm-inbox.utils';

type PaymentSource = 'amount' | 'order';

/**
 * QUI-1218 · Payment link from the chat: a free amount or the pending balance
 * of an order of the customer. The API creates the payment request (the same
 * public «Pagar» page as deposits) and sends its link as a message; when it is
 * paid the thread shows «Pago recibido».
 */
@Component({
  selector: 'app-crm-payment-link-modal',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    SelectorComponent,
    CurrencyPipe,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Enviar link de pago"
      subtitle="El cliente recibe un enlace para pagar en línea o por transferencia."
      size="sm"
    >
      <div class="flex flex-col gap-4">
        <div class="flex gap-2" role="radiogroup" aria-label="Qué cobrar">
          <button
            type="button"
            role="radio"
            class="inline-flex h-9 flex-1 items-center justify-center gap-1 rounded-xl border text-sm font-semibold"
            [class]="source() === 'amount' ? 'border-primary/25 bg-primary/10 text-primary-on-tint' : 'border-[var(--color-border)] text-[var(--color-text-secondary)]'"
            [attr.aria-checked]="source() === 'amount'"
            (click)="source.set('amount')"
          >
            <app-icon name="credit-card" [size]="14"></app-icon>
            Monto libre
          </button>
          <button
            type="button"
            role="radio"
            class="inline-flex h-9 flex-1 items-center justify-center gap-1 rounded-xl border text-sm font-semibold disabled:opacity-50"
            [class]="source() === 'order' ? 'border-primary/25 bg-primary/10 text-primary-on-tint' : 'border-[var(--color-border)] text-[var(--color-text-secondary)]'"
            [attr.aria-checked]="source() === 'order'"
            [disabled]="!conversation().customer"
            (click)="source.set('order')"
          >
            <app-icon name="file-text" [size]="14"></app-icon>
            Desde un pedido
          </button>
        </div>

        @if (source() === 'amount') {
          <app-input
            label="Monto"
            [currency]="true"
            [ngModel]="amount()"
            (ngModelChange)="amount.set($event)"
          ></app-input>
        } @else {
          @if (ordersLoading()) {
            <div class="flex items-center gap-2 text-sm text-[var(--color-text-secondary)]" role="status">
              <app-icon name="loader-2" [size]="14" [spin]="true"></app-icon>
              Cargando pedidos…
            </div>
          } @else if (orders().length === 0) {
            <p class="text-sm text-[var(--color-text-secondary)]" data-testid="no-orders">
              Este cliente no tiene pedidos con saldo pendiente.
            </p>
          } @else {
            <app-selector
              label="Pedido"
              placeholder="Elige un pedido"
              [options]="orderOptions()"
              [ngModel]="orderId()"
              (ngModelChange)="orderId.set($event ? +$event : null)"
            ></app-selector>
            @if (selectedOrder(); as order) {
              <p class="text-sm text-[var(--color-text-secondary)]">
                Se cobrará el saldo pendiente: <strong>{{ order.remaining_balance | currency }}</strong>
              </p>
              <p class="text-xs text-[var(--color-text-secondary)]" data-testid="order-payment-notice">
                Cuando el cliente pague, el chat mostrará «Pago recibido», pero el pago no se
                registra solo en el pedido: regístralo en el pedido.
              </p>
            }
          }
        }

        <app-input
          label="Concepto (opcional)"
          [placeholder]="source() === 'order' ? 'Pedido y número' : 'Ej.: Anticipo de tu compra'"
          [maxlength]="200"
          [ngModel]="description()"
          (ngModelChange)="description.set($event)"
        ></app-input>
      </div>

      <div slot="footer" class="flex flex-wrap justify-end gap-3">
        <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          size="md"
          [disabled]="!canSubmit()"
          [loading]="saving()"
          (clicked)="submit()"
        >
          Crear y enviar
        </app-button>
      </div>
    </app-modal>
  `,
})
export class PaymentLinkModalComponent {
  private readonly inbox = inject(CrmInboxService);
  private readonly toast = inject(ToastService);

  readonly isOpen = model(false);
  readonly conversation = input.required<CrmConversation>();
  /** The link went out as a message of the conversation. */
  readonly sent = output<CrmMessage>();

  protected readonly source = signal<PaymentSource>('amount');
  protected readonly amount = signal<number | null>(null);
  protected readonly description = signal('');
  protected readonly orderId = signal<number | null>(null);
  protected readonly orders = signal<CrmPayableOrder[]>([]);
  protected readonly ordersLoading = signal(false);
  protected readonly saving = signal(false);
  /** One id per opening: a double click never creates two links. */
  private requestId = newClientRequestId();

  protected readonly orderOptions = computed<SelectorOption[]>(() =>
    this.orders().map((order) => ({
      value: order.id,
      label: `Pedido ${order.order_number}`,
    })),
  );

  protected readonly selectedOrder = computed(
    () => this.orders().find((order) => order.id === this.orderId()) ?? null,
  );

  protected readonly canSubmit = computed(() => {
    if (this.saving()) return false;
    if (this.source() === 'order') return this.selectedOrder() !== null;
    return Number(this.amount() ?? 0) > 0;
  });

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      untracked(() => this.reset());
    });
    effect(() => {
      if (this.isOpen() && this.source() === 'order') {
        untracked(() => void this.loadOrders());
      }
    });
  }

  protected async submit(): Promise<void> {
    if (!this.canSubmit()) return;
    const description = this.description().trim() || undefined;
    const body =
      this.source() === 'order'
        ? { order_id: this.orderId() as number, description, client_request_id: this.requestId }
        : { amount: Number(this.amount()), description, client_request_id: this.requestId };
    this.saving.set(true);
    try {
      const result = await firstValueFrom(
        this.inbox.sendPaymentLink(this.conversation().id, body),
      );
      this.toast.success('Link de pago enviado');
      this.isOpen.set(false);
      this.sent.emit(result.message);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }

  private async loadOrders(): Promise<void> {
    if (this.ordersLoading()) return;
    this.ordersLoading.set(true);
    try {
      this.orders.set(
        await firstValueFrom(this.inbox.payableOrders(this.conversation().id)),
      );
    } catch (error) {
      this.orders.set([]);
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.ordersLoading.set(false);
    }
  }

  private reset(): void {
    this.source.set('amount');
    this.amount.set(null);
    this.description.set('');
    this.orderId.set(null);
    this.orders.set([]);
    this.requestId = newClientRequestId();
  }
}
