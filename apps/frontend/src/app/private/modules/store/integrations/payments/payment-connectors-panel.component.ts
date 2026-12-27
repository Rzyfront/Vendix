import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';

import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import {
  AlertBannerComponent,
  BadgeComponent,
  ButtonComponent,
  IconComponent,
  ModalComponent,
  ToastService,
} from '../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { formatStoreDateTime } from '../../../../../shared/utils/date.util';
import { CONNECTION_STATE_VIEW, type ConnectionState } from '../connectors/connectors.list';
import {
  type DisconnectImpact,
  type PaymentConnector,
  PaymentConnectorsService,
} from './payment-connectors.service';
import { PaymentGatewayModalComponent } from './payment-gateway-modal.component';

/**
 * QUI-1405 · Conectores › Pagos: a card per gateway with its state. Where each
 * method is offered, its order and amounts stay in Métodos de pago.
 */
@Component({
  selector: 'app-payment-connectors-panel',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [
    AlertBannerComponent,
    BadgeComponent,
    ButtonComponent,
    IconComponent,
    ModalComponent,
    PaymentGatewayModalComponent,
    RouterLink,
  ],
  template: `
    @if (loadError()) {
      <app-alert-banner variant="danger" icon="triangle-alert" tone="token">
        {{ loadError() }}
        <button type="button" class="ml-2 font-semibold underline" (click)="load()">Reintentar</button>
      </app-alert-banner>
    } @else if (loading() && !connectors().length) {
      <p class="text-sm text-text-secondary">Consultando…</p>
    } @else if (!connectors().length) {
      <p class="text-sm text-text-secondary">Por ahora no hay pasarelas de pago disponibles.</p>
    }

    <ul class="grid gap-4 lg:grid-cols-2" aria-label="Pasarelas de pago">
      @for (c of connectors(); track c.gateway) {
        <li
          class="flex flex-col gap-4 rounded-2xl border border-border bg-surface p-4 md:p-6"
          [attr.data-testid]="'gateway-' + c.gateway"
        >
          <div class="flex items-start gap-4">
            <span class="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <app-icon name="credit-card" [size]="20" />
            </span>
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <h2 class="text-base font-semibold text-text-primary">{{ c.label }}</h2>
                <app-badge size="sm" [variant]="stateView[c.status].variant">
                  {{ stateView[c.status].label }}
                </app-badge>
                @if (c.environment; as env) {
                  <app-badge size="sm" [variant]="env.kind === 'production' ? 'primary' : 'warning'">
                    {{ env.label }}
                  </app-badge>
                }
              </div>
              <p class="mt-1 text-sm text-text-secondary">{{ c.description }}</p>
            </div>
          </div>

          @if (c.problem) {
            <p class="text-sm text-error" data-testid="gateway-problem">{{ c.problem }}</p>
          }
          @if (c.checked_at) {
            <p class="text-xs text-text-secondary">Última prueba: {{ date(c.checked_at) }}</p>
          }
          @if (c.status !== 'disconnected') {
            <p class="text-sm text-text-primary" data-testid="gateway-method">
              {{
                c.method_enabled
                  ? 'Activo para cobrar.'
                  : 'Aún no se ofrece a tus clientes.'
              }}
              <a class="font-semibold text-primary underline" routerLink="/admin/settings/payments">
                {{ c.method_enabled ? 'Ver en Métodos de pago' : 'Activar en Métodos de pago' }}
              </a>
            </p>
          } @else if (c.keys_deleted_at) {
            <p class="text-xs text-text-secondary" data-testid="gateway-keys-kept">
              Hay pagos o devoluciones en camino. Guardamos las llaves solo para confirmarlos y las
              borramos después del {{ date(c.keys_deleted_at) }}.
            </p>
          }

          <div class="mt-auto flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            @if (c.status === 'disconnected') {
              <app-button data-testid="gateway-connect" (clicked)="edit(c)">Conectar</app-button>
            } @else {
              <app-button
                variant="outline"
                data-testid="gateway-test"
                [loading]="testing() === c.gateway"
                [disabled]="testing() !== null"
                (clicked)="test(c)"
              >
                Probar
              </app-button>
              <app-button variant="outline" data-testid="gateway-edit" (clicked)="edit(c)">
                Cambiar llaves
              </app-button>
              <app-button
                variant="outline-danger"
                data-testid="gateway-disconnect"
                [loading]="asking() === c.gateway"
                [disabled]="asking() !== null"
                (clicked)="askDisconnect(c)"
              >
                Desconectar
              </app-button>
            }
          </div>
        </li>
      }
    </ul>

    <app-payment-gateway-modal
      [connector]="editing()"
      [(isOpen)]="editOpen"
      (saved)="replace($event)"
    />

    <app-modal
      [isOpen]="!!leaving()"
      (isOpenChange)="closeDisconnect($event)"
      [title]="'Desconectar ' + (leaving()?.connector?.label ?? '')"
      size="sm"
    >
      @if (leaving(); as l) {
        <ul class="flex list-disc flex-col gap-2 pl-5 text-sm text-text-primary" data-testid="disconnect-impact">
          @if (l.impact.method_enabled) {
            <li>
              Dejas de cobrar con {{ l.connector.label }} en el punto de venta, la tienda en línea, las
              mesas y los enlaces de pago.
            </li>
          }
          @if (l.impact.pending_payments.count; as count) {
            <li>
              {{ count === 1 ? 'Hay 1 pago pendiente' : 'Hay ' + count + ' pagos pendientes' }} por
              {{ money(l.impact.pending_payments.amount) }}. Si el cliente termina de pagar en los
              próximos 3 días, se confirma igual.
            </li>
          }
          @if (l.impact.open_refunds; as refunds) {
            <li>
              {{ refunds === 1 ? 'Hay 1 devolución' : 'Hay ' + refunds + ' devoluciones' }} sin confirmar
              por {{ l.connector.label }}. Guardamos las llaves hasta que se confirme o la cierres.
            </li>
          }
          @if (l.impact.active_payment_links; as links) {
            <li>
              {{ links === 1 ? 'Hay 1 enlace de pago activo' : 'Hay ' + links + ' enlaces de pago activos' }}.
              Si un cliente lo usa, el dinero llega a tu cuenta de {{ l.connector.label }}, pero Vendix
              puede no registrarlo.
            </li>
          }
          <li>No podrás devolver desde Vendix los pagos ya hechos con tarjeta por {{ l.connector.label }}.</li>
          <li>Para volver a usarlo tendrás que escribir las llaves otra vez.</li>
        </ul>
      }
      <div slot="footer" class="flex w-full flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <app-button variant="ghost" (clicked)="closeDisconnect(false)">Cancelar</app-button>
        <app-button
          variant="danger"
          data-testid="disconnect-confirm"
          [loading]="disconnecting()"
          [disabled]="disconnecting()"
          (clicked)="disconnect()"
        >
          Desconectar
        </app-button>
      </div>
    </app-modal>
  `,
})
export class PaymentConnectorsPanelComponent {
  private readonly api = inject(PaymentConnectorsService);
  private readonly toast = inject(ToastService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly stateView = CONNECTION_STATE_VIEW;
  protected readonly connectors = signal<PaymentConnector[]>([]);
  protected readonly loading = signal(false);
  protected readonly loadError = signal<string | null>(null);
  protected readonly testing = signal<string | null>(null);
  protected readonly editing = signal<PaymentConnector | null>(null);
  protected readonly editOpen = signal(false);
  protected readonly leaving = signal<{ connector: PaymentConnector; impact: DisconnectImpact } | null>(null);
  /** Whose disconnection is being checked. */
  protected readonly asking = signal<string | null>(null);
  protected readonly disconnecting = signal(false);

  /** One badge for all: a problem shows first, then any connection. */
  readonly connection = computed<ConnectionState>(() => {
    if (this.loading()) return 'loading';
    if (this.loadError()) return 'unknown';
    const states = this.connectors().map(({ status }) => status);
    if (states.includes('problem')) return 'problem';
    return states.includes('connected') ? 'connected' : 'disconnected';
  });

  constructor() {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.loadError.set(null);
    this.api
      .list()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (connectors) => {
          this.connectors.set(connectors);
          this.loading.set(false);
        },
        error: (error: unknown) => {
          this.loadError.set(parseApiError(error).userMessage);
          this.loading.set(false);
        },
      });
  }

  protected edit(connector: PaymentConnector): void {
    this.editing.set(connector);
    this.editOpen.set(true);
  }

  protected replace(connector: PaymentConnector): void {
    this.connectors.update((all) =>
      all.map((one) => (one.gateway === connector.gateway ? connector : one)),
    );
  }

  protected test({ gateway }: PaymentConnector): void {
    if (this.testing()) return;
    this.testing.set(gateway);
    this.api
      .test(gateway)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ ok, message, connector }) => {
          this.testing.set(null);
          this.replace(connector);
          if (ok) this.toast.success(message);
          else this.toast.error(message);
        },
        error: (error: unknown) => {
          this.testing.set(null);
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }

  /** Nothing is disconnected without saying first what stops working. */
  protected askDisconnect(connector: PaymentConnector): void {
    if (this.asking()) return;
    this.asking.set(connector.gateway);
    this.api
      .disconnectImpact(connector.gateway)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (impact) => {
          this.asking.set(null);
          this.leaving.set({ connector, impact });
        },
        error: (error: unknown) => {
          this.asking.set(null);
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }

  protected closeDisconnect(open: boolean): void {
    if (!open && !this.disconnecting()) this.leaving.set(null);
  }

  protected disconnect(): void {
    const connector = this.leaving()?.connector;
    if (!connector || this.disconnecting()) return;
    this.disconnecting.set(true);
    this.api
      .disconnect(connector.gateway)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.disconnecting.set(false);
          this.leaving.set(null);
          this.replace(updated);
          this.toast.success(`${updated.label} quedó desconectado.`);
        },
        error: (error: unknown) => {
          this.disconnecting.set(false);
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }

  protected money(amount: number): string {
    return this.currency.format(amount);
  }

  protected date(value: string): string {
    return formatStoreDateTime(value, this.settings.timezone());
  }
}
