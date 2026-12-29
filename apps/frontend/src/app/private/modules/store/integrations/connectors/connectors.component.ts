import { ChangeDetectionStrategy, Component, computed, inject, viewChild } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import {
  AlertBannerComponent,
  BadgeComponent,
  IconComponent,
  StickyHeaderComponent,
} from '../../../../../shared/components';
import type { StickyHeaderActionButton } from '../../../../../shared/components';
import { SETTING_QUERY_PARAM } from '../../settings/center/settings-link';
import { ChannelsComponent } from '../channels/channels.component';
import { MessagingChannelCardsComponent } from '../channels/messaging-channels/messaging-channel-cards.component';
import { McpPanelComponent } from '../mcp/mcp-panel.component';
import { PaymentConnectorsPanelComponent } from '../payments/payment-connectors-panel.component';
import {
  CONNECTION_STATE_VIEW,
  CONNECTOR_QUERY_PARAM,
  CONNECTORS,
  type ConnectionState,
  type ConnectorId,
  requestedConnector,
} from './connectors.list';

/**
 * QUI-1384 · Conectores: every connection of the store with outside services,
 * one entry per type with its state, and under them the open one. Formerly
 * «Canales». Every panel the person may use stays mounted: changing type must not cut a WhatsApp
 * connection in progress nor lose what is being typed.
 */
@Component({
  selector: 'app-connectors',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AlertBannerComponent,
    BadgeComponent,
    ChannelsComponent,
    IconComponent,
    McpPanelComponent,
    MessagingChannelCardsComponent,
    PaymentConnectorsPanelComponent,
    StickyHeaderComponent,
  ],
  template: `
    <section class="w-full">
      <app-sticky-header
        title="Conectores"
        subtitle="Conecta tu tienda con servicios externos."
        icon="plug"
        [actions]="headerActions()"
        (actionClicked)="refresh()"
      ></app-sticky-header>

      <ul
        class="mb-5 grid gap-2 sm:grid-cols-[repeat(auto-fit,minmax(12rem,1fr))]"
        aria-label="Tipos de conexión"
      >
        @for (connector of connectors(); track connector.id) {
          <li>
            <button
              type="button"
              class="flex min-h-12 w-full items-center gap-3 rounded-xl border px-3 py-2 text-left transition-colors sm:min-h-16"
              [class]="
                connector.id === active()
                  ? 'border-primary bg-primary/10'
                  : 'border-[var(--color-border)] bg-[var(--color-surface)]'
              "
              [attr.aria-current]="connector.id === active() ? 'true' : null"
              [attr.data-testid]="'connector-' + connector.id"
              (click)="open(connector.id)"
            >
              <app-icon [name]="connector.icon" [size]="18" class="shrink-0 text-primary"></app-icon>
              <span
                class="flex min-w-0 flex-1 items-center justify-between gap-2 sm:flex-col sm:items-start sm:gap-1"
              >
                <span class="text-sm font-semibold text-[var(--color-text-primary)]">
                  {{ connector.label }}
                </span>
                <app-badge [variant]="connector.state.variant" size="xs">
                  {{ connector.state.label }}
                </app-badge>
              </span>
            </button>
          </li>
        }
      </ul>

      @if (allowed('whatsapp')) {
        <div [class.hidden]="active() !== 'whatsapp'" data-testid="panel-whatsapp">
          <app-integrations-channels />
        </div>
      }
      @if (allowed('mensajes')) {
        <div
          [class.hidden]="active() !== 'mensajes' && active() !== 'correo'"
          data-testid="panel-messaging"
        >
          <app-messaging-channel-cards [show]="active() === 'correo' ? 'email' : 'sms'" />
        </div>
      }
      @if (allowed('pagos')) {
        <div [class.hidden]="active() !== 'pagos'" data-testid="panel-pagos">
          <app-payment-connectors-panel />
        </div>
      }
      @if (allowed('ia')) {
        <div [class.hidden]="active() !== 'ia'" data-testid="panel-ia">
          <app-mcp-panel />
        </div>
      }
      @if (!allowed(active())) {
        <app-alert-banner variant="warning" icon="lock" tone="token">
          No tienes acceso a esta conexión. Pídelo a quien administra la tienda.
        </app-alert-banner>
      }
    </section>
  `,
})
export class ConnectorsComponent {
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly auth = inject(AuthFacade);
  private readonly query = toSignal(this.route.queryParamMap, { initialValue: null });

  private readonly whatsapp = viewChild(ChannelsComponent);
  private readonly messaging = viewChild(MessagingChannelCardsComponent);
  private readonly payments = viewChild(PaymentConnectorsPanelComponent);
  private readonly mcp = viewChild(McpPanelComponent);

  protected readonly active = computed(() =>
    requestedConnector(
      this.query()?.get(CONNECTOR_QUERY_PARAM) ?? null,
      this.query()?.get(SETTING_QUERY_PARAM) ?? null,
      CONNECTORS.filter(({ id }) => this.allowed(id)),
    ),
  );

  private readonly states = computed<Record<ConnectorId, ConnectionState>>(() => ({
    whatsapp: this.whatsapp()?.connection() ?? 'unknown',
    mensajes: this.messaging()?.smsConnection() ?? 'unknown',
    correo: this.messaging()?.emailConnection() ?? 'unknown',
    pagos: this.payments()?.connection() ?? 'unknown',
    ia: this.mcp()?.connection() ?? 'unknown',
  }));

  protected readonly connectors = computed(() =>
    CONNECTORS.filter(({ id }) => this.allowed(id)).map((connector) => ({
      ...connector,
      state: CONNECTION_STATE_VIEW[this.states()[connector.id]],
    })),
  );

  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() => [
    {
      id: 'refresh',
      label: 'Actualizar',
      variant: 'outline',
      icon: 'refresh-cw',
      loading: this.states()[this.active()] === 'loading',
    },
  ]);

  protected allowed(id: ConnectorId): boolean {
    // The AI connection acts for the person, so it asks everybody for its permission.
    if (id !== 'ia' && this.auth.isOwner()) return true;
    return CONNECTORS.some((connector) => connector.id === id && this.auth.hasPermission(connector.permission));
  }

  protected open(id: ConnectorId): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { [CONNECTOR_QUERY_PARAM]: id, [SETTING_QUERY_PARAM]: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /** Only the open type, so what is being typed in another one is not lost. */
  protected refresh(): void {
    switch (this.active()) {
      case 'whatsapp':
        void this.whatsapp()?.loadState();
        break;
      case 'pagos':
        this.payments()?.load();
        break;
      case 'ia':
        this.mcp()?.load();
        break;
      default:
        void this.messaging()?.load();
    }
  }
}
