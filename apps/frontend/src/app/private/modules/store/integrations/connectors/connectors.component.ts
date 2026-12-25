import { ChangeDetectionStrategy, Component, computed, inject, viewChild } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';

import {
  BadgeComponent,
  IconComponent,
  StickyHeaderComponent,
} from '../../../../../shared/components';
import type { StickyHeaderActionButton } from '../../../../../shared/components';
import { SETTING_QUERY_PARAM } from '../../settings/center/settings-link';
import { ChannelsComponent } from '../channels/channels.component';
import { MessagingChannelCardsComponent } from '../channels/messaging-channels/messaging-channel-cards.component';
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
 * «Canales». Every panel stays mounted: changing type must not cut a WhatsApp
 * connection in progress nor lose what is being typed.
 */
@Component({
  selector: 'app-connectors',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    BadgeComponent,
    ChannelsComponent,
    IconComponent,
    MessagingChannelCardsComponent,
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

      <div [class.hidden]="active() !== 'whatsapp'" data-testid="panel-whatsapp">
        <app-integrations-channels />
      </div>
      <div
        [class.hidden]="active() !== 'mensajes' && active() !== 'correo'"
        data-testid="panel-messaging"
      >
        <app-messaging-channel-cards [show]="active() === 'correo' ? 'email' : 'sms'" />
      </div>
    </section>
  `,
})
export class ConnectorsComponent {
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly query = toSignal(this.route.queryParamMap, { initialValue: null });

  private readonly whatsapp = viewChild.required(ChannelsComponent);
  private readonly messaging = viewChild.required(MessagingChannelCardsComponent);

  protected readonly active = computed(() =>
    requestedConnector(
      this.query()?.get(CONNECTOR_QUERY_PARAM) ?? null,
      this.query()?.get(SETTING_QUERY_PARAM) ?? null,
    ),
  );

  private readonly states = computed<Record<ConnectorId, ConnectionState>>(() => ({
    whatsapp: this.whatsapp().connection(),
    mensajes: this.messaging().smsConnection(),
    correo: this.messaging().emailConnection(),
  }));

  protected readonly connectors = computed(() =>
    CONNECTORS.map((connector) => ({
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
    void (this.active() === 'whatsapp' ? this.whatsapp().loadState() : this.messaging().load());
  }
}
