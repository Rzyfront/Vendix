import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  ButtonComponent,
  CardComponent,
  EmptyStateComponent,
  IconComponent,
  ItemListCardConfig,
  ResponsiveDataViewComponent,
  StepsLineComponent,
  StepsLineItem,
  StickyHeaderActionButton,
  StickyHeaderBadgeColor,
  StickyHeaderComponent,
  TableAction,
  TableColumn,
} from '../../../../shared/components/index';
import { CurrencyPipe, CurrencyFormatService } from '../../../../shared/pipes/currency';
import { ToastService } from '../../../../shared/components/toast/toast.service';

// Sub-componentes admin REUSADOS TAL CUAL (planillas de despacho). El lado
// carrier de "Mi Ruta" comparte exactamente la misma forma de ruta/parada, así
// que compone los modales/vistas existentes en lugar de reskinnear la página.
import { RouteSerialsComponent } from '../../store/planillas-rutas/components/route-serials/route-serials.component';
import { StopSettleModalComponent } from '../../store/planillas-rutas/components/stop-settle-modal/stop-settle-modal.component';
import { StopReleaseModalComponent } from '../../store/planillas-rutas/components/stop-release-modal/stop-release-modal.component';
import { PlanillaCloseModalComponent } from '../../store/planillas-rutas/components/planilla-close-modal/planilla-close-modal.component';
import { StopDetailModalComponent } from '../../store/planillas-rutas/components/stop-detail-modal/stop-detail-modal.component';

import {
  CARD_TERMINAL_DUE_LABEL,
  stopCardTerminalDue,
} from '../../store/planillas-rutas/utils/card-terminal-due.util';
import { RoutePositionPublisherService } from '../../store/planillas-rutas/services/route-position-publisher.service';
import { ActiveRouteStore } from '../state/active-route.store';
import { warnUnprintedTickets } from '../utils/unprinted-tickets.util';
import { RepartosService } from '../services/repartos.service';
import type {
  CloseDispatchRouteDto,
  DispatchRouteStatus,
  DispatchRouteStop,
  ReleaseStopDto,
  SettleStopDto,
} from '../interfaces/repartos.interface';
// `DispatchDeliveryAddress` no se re-exporta desde `repartos.interface`; se
// importa como tipo directamente desde la interfaz de planillas (misma fuente
// que usa `repartos.interface` internamente) para portar el gate de dirección.
import type { DispatchDeliveryAddress } from '../../store/planillas-rutas/interfaces/planilla.interface';
// Detalle completo de la remisión (Items 4+5): mismo tipo que consume el modal
// admin, para alimentar `[note]` con cliente/dirección/total/fecha/ítems.
import type {
  ConfirmDispatchNoteItemSerialsDto,
  DispatchNote,
} from '../../store/dispatch-notes/interfaces/dispatch-note.interface';
import type { DispatchNoteAddressPayload } from '../../../../shared/components/dispatch-note-address-editor/dispatch-note-address-editor.service';
import type { Observable } from 'rxjs';

/**
 * Fase F4 — "Mi Ruta activa" (`/repartos/ruta`).
 *
 * Página donde el repartidor (rol `carrier`, app_type STORE_DELIVERY) ejecuta su
 * recorrido: inicia (dispatch), entrega/cobra cada parada (settle → delivered |
 * rejected), libera las no entregadas (release) y cierra cuadrando el efectivo
 * (close). Lee la ruta activa del singleton `ActiveRouteStore` y muta el estado
 * vía `RepartosService` (namespace `/store/carrier/*`), NO `PlanillasRutasService`.
 *
 * Compone los sub-componentes admin de planillas TAL CUAL (settle / release /
 * close / detail modals + ResponsiveDataView + StickyHeader + StepsLine); es un
 * SUBSET de acciones carrier (sin void / scanner IA / PDF).
 *
 * Zoneless-safe: todo el estado observado por la plantilla vive en signals del
 * store o locales; los derivados son `computed`.
 */
@Component({
  selector: 'app-ruta-activa-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    RouterLink,
    ButtonComponent,
    CardComponent,
    EmptyStateComponent,
    IconComponent,
    CurrencyPipe,
    StickyHeaderComponent,
    StepsLineComponent,
    ResponsiveDataViewComponent,
    StopSettleModalComponent,
    StopReleaseModalComponent,
    PlanillaCloseModalComponent,
    StopDetailModalComponent,
    RouteSerialsComponent,
  ],
  template: `
    <div class="w-full min-h-screen">
      <app-sticky-header
        title="Mi Ruta"
        [subtitle]="headerSubtitle()"
        icon="truck"
        [badgeText]="route() ? statusLabel(route()!.status) : ''"
        [badgeColor]="headerBadgeColor()"
        [actions]="headerActions()"
        (actionClicked)="onHeaderAction($event)"
      ></app-sticky-header>

      <div class="p-3 md:p-4 space-y-4">
        @if (publisher.state() === 'denied') {
          <p class="text-xs text-text-secondary">
            Activa el permiso de ubicación para que el equipo vea tu recorrido.
          </p>
        } @else if (publisher.state() === 'unavailable') {
          <p class="text-xs text-text-secondary">
            Tu dispositivo no permite compartir la ubicación, el equipo no verá
            tu recorrido.
          </p>
        }
        @if (showRouteSelector()) {
          <!-- QUI-660: elegir entre mi ruta del pool y las planillas asignadas -->
          <div class="space-y-1.5">
            <p class="text-xs font-semibold uppercase tracking-wide text-text-secondary">
              Mis planillas
            </p>
            <div class="flex gap-2 overflow-x-auto pb-1" role="tablist">
              @if (hasPoolRoute() || selectedRouteId() === null) {
                <button
                  type="button"
                  role="tab"
                  class="shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors"
                  [class.border-primary]="selectedRouteId() === null"
                  [class.bg-primary]="selectedRouteId() === null"
                  [class.text-white]="selectedRouteId() === null"
                  [class.border-border]="selectedRouteId() !== null"
                  [attr.aria-selected]="selectedRouteId() === null"
                  (click)="selectRoute(null)"
                >
                  Mi ruta del pool
                </button>
              }
              @for (a of assignedRoutes(); track a.id) {
                <button
                  type="button"
                  role="tab"
                  class="shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors"
                  [class.border-primary]="selectedRouteId() === a.id"
                  [class.bg-primary]="selectedRouteId() === a.id"
                  [class.text-white]="selectedRouteId() === a.id"
                  [class.border-border]="selectedRouteId() !== a.id"
                  [attr.aria-selected]="selectedRouteId() === a.id"
                  (click)="selectRoute(a.id)"
                >
                  {{ a.route_number }} · {{ statusLabel(a.status) }}
                </button>
              }
            </div>
            @if (route() && route()!.is_carrier_route === false) {
              <p class="flex items-center gap-1 text-xs text-text-secondary">
                <app-icon name="user-check" [size]="12"></app-icon>
                Asignada por la tienda
              </p>
            }
          </div>
        }
        @if (loadErrorMessage(); as err) {
          <!-- QUI-660 r3: fallo de red al cargar; la planilla sigue seleccionada -->
          <div
            class="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface p-3"
            role="alert"
          >
            <p class="flex min-w-0 items-center gap-2 text-sm text-text-primary">
              <app-icon name="alert-triangle" [size]="16"></app-icon>
              <span>{{ err }}</span>
            </p>
            <app-button
              variant="outline"
              size="sm"
              [loading]="loading()"
              (clicked)="retryLoad()"
            >
              <app-icon slot="icon" name="refresh-cw" [size]="14"></app-icon>
              Reintentar
            </app-button>
          </div>
        }
        @if (loading() && !route()) {
          <div class="py-12 text-center text-sm text-text-secondary">
            Cargando tu ruta…
          </div>
        } @else if (route(); as r) {
          <!-- Estado terminal: ruta anulada por el admin -->
          @if (r.status === 'voided') {
            <app-card shadow="sm" [responsivePadding]="true">
              <div class="flex items-start gap-3">
                <span
                  class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-red-50 border border-red-200 text-red-600"
                >
                  <app-icon name="x-circle" [size]="20"></app-icon>
                </span>
                <div class="min-w-0">
                  <p class="text-sm font-bold text-gray-900">Ruta anulada</p>
                  <p class="mt-0.5 text-sm text-text-secondary">
                    Esta ruta fue anulada por la tienda. No hay acciones
                    disponibles.
                    @if (r.void_reason) {
                      <span class="block mt-1">Motivo: {{ r.void_reason }}</span>
                    }
                  </p>
                </div>
              </div>
            </app-card>
          } @else {
            <!-- Stepper de estado de la ruta -->
            <app-card [padding]="false" shadow="sm">
              <div class="px-2 py-2">
                <app-steps-line
                  [steps]="stepperItems()"
                  [currentStep]="stepperCurrentIndex()"
                  size="md"
                ></app-steps-line>
              </div>
            </app-card>

            <!-- GATE de despacho: paradas sin dirección de entrega -->
            @if (r.status === 'draft' && stopsWithoutAddress().length > 0) {
              <div
                class="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 flex items-start gap-3"
              >
                <app-icon
                  name="alert-triangle"
                  [size]="18"
                  class="text-amber-600 mt-0.5 shrink-0"
                ></app-icon>
                <div class="min-w-0 text-sm text-amber-800">
                  <p class="font-semibold">
                    No puedes iniciar: hay paradas sin dirección de entrega
                  </p>
                  <p class="mt-0.5 text-amber-700">
                    Falta dirección en {{ stopsWithoutAddressLabel() }}. Pide a la
                    tienda que la complete antes de iniciar el recorrido.
                  </p>
                </div>
              </div>
            }

            <!-- Resumen del recorrido (hero con gradiente de marca) -->
            <div class="route-hero">
              <span class="route-hero-blob route-hero-blob--1" aria-hidden="true"></span>
              <span class="route-hero-blob route-hero-blob--2" aria-hidden="true"></span>
              <app-icon
                name="truck"
                [size]="128"
                class="route-hero-ghost"
                aria-hidden="true"
              ></app-icon>

              <div class="route-hero-content">
                <div class="grid grid-cols-2 md:grid-cols-4 gap-2.5">
                  <div class="route-hero-chip">
                    <span class="route-hero-chip-label">Paradas</span>
                    <span class="route-hero-chip-value">{{ stops().length }}</span>
                  </div>
                  <div class="route-hero-chip">
                    <span class="route-hero-chip-label">Pendientes</span>
                    <span class="route-hero-chip-value">{{ pendingCount() }}</span>
                  </div>
                  <div class="route-hero-chip">
                    <span class="route-hero-chip-label">A recaudar</span>
                    <span class="route-hero-chip-value">{{ +r.total_to_collect | currency }}</span>
                  </div>
                  <div class="route-hero-chip">
                    <span class="route-hero-chip-label">Recaudado</span>
                    <span class="route-hero-chip-value">{{ +r.total_collected | currency }}</span>
                  </div>
                </div>

                @if (cardDueTotal() > 0) {
                  <div class="route-hero-payout">
                    <span class="inline-flex items-center gap-1.5">
                      <app-icon name="credit-card" [size]="15"></app-icon>
                      {{ cardDueLabel }}
                    </span>
                    <span class="font-extrabold">{{ cardDueTotal() | currency }}</span>
                  </div>
                }

                @if (payoutEstimated() != null) {
                  <div class="route-hero-payout">
                    <span class="inline-flex items-center gap-1.5">
                      <app-icon name="hand-coins" [size]="15"></app-icon>
                      Tu pago estimado
                    </span>
                    <span class="font-extrabold">
                      {{ payoutEstimated()! | currency }}
                    </span>
                  </div>
                }
              </div>
            </div>

            <!-- Análisis de cierre (ruta cerrada, read-only) -->
            @if (r.status === 'closed') {
              <app-card shadow="sm" [responsivePadding]="true" [showHeader]="true">
                <div slot="header" class="flex items-center gap-3">
                  <span
                    class="w-10 h-10 rounded-lg bg-green-50 border border-green-200 flex items-center justify-center text-green-600"
                  >
                    <app-icon name="check-circle" size="18"></app-icon>
                  </span>
                  <div class="flex flex-col">
                    <span class="text-sm font-bold text-gray-900"
                      >Ruta cerrada</span
                    >
                    <span class="text-xs text-text-secondary"
                      >Cuadre final del recorrido</span
                    >
                  </div>
                </div>

                <div class="space-y-2">
                  <div class="flex justify-between items-center text-sm">
                    <span class="text-text-secondary">Total recaudado</span>
                    <span class="font-semibold text-green-600">{{
                      +r.total_collected | currency
                    }}</span>
                  </div>
                  <div class="flex justify-between items-center text-sm">
                    <span class="text-text-secondary">A crédito</span>
                    <span class="font-semibold text-amber-600">{{
                      +r.total_credit | currency
                    }}</span>
                  </div>
                  <div class="flex justify-between items-center text-sm">
                    <span class="text-text-secondary">Retenciones</span>
                    <span class="font-semibold text-gray-900">{{
                      +r.total_withholdings | currency
                    }}</span>
                  </div>
                  @if (r.declared_cash != null) {
                    <div class="flex justify-between items-center text-sm">
                      <span class="text-text-secondary">Efectivo declarado</span>
                      <span class="font-semibold text-gray-900">{{
                        +r.declared_cash | currency
                      }}</span>
                    </div>
                  }
                </div>

                @if (r.cash_variance != null) {
                  <div
                    class="mt-4 p-4 rounded-lg flex items-center gap-3"
                    [class]="varianceClass()"
                  >
                    <app-icon [name]="varianceIcon()" [size]="22"></app-icon>
                    <div class="flex flex-col">
                      <span
                        class="text-xs uppercase tracking-wide font-semibold opacity-80"
                      >
                        Diferencia de caja {{ varianceLabel() }}
                      </span>
                      <span class="text-xl sm:text-2xl font-black leading-tight">
                        {{ +r.cash_variance | currency }}
                      </span>
                    </div>
                  </div>
                }

                @if (payoutEarned() != null) {
                  <div
                    class="mt-3 p-4 rounded-lg bg-primary-50 border border-primary-200 flex items-center gap-3"
                  >
                    <app-icon name="wallet" [size]="22" class="text-primary-600"></app-icon>
                    <div class="flex flex-col">
                      <span
                        class="text-xs uppercase tracking-wide font-semibold text-primary-700 opacity-80"
                      >
                        Tu pago por esta ruta
                      </span>
                      <span class="text-xl sm:text-2xl font-black leading-tight text-primary-700">
                        {{ payoutEarned()! | currency }}
                      </span>
                    </div>
                  </div>
                }
              </app-card>
            }

            <!-- Paradas -->
            <app-card [padding]="true">
              <div class="flex items-center justify-between gap-2 mb-3">
                <h2 class="text-lg font-semibold">
                  Paradas ({{ stops().length }})
                </h2>
                @if (stops().length > 0) {
                  <app-button
                    variant="outline"
                    size="sm"
                    routerLink="/repartos/mapa"
                  >
                    <app-icon slot="icon" name="map-pin" [size]="16"></app-icon>
                    Ver mapa
                  </app-button>
                }
              </div>

              <app-responsive-data-view
                [data]="stopRows()"
                [columns]="stopColumns"
                [actions]="stopActions"
                [cardConfig]="stopCardConfig"
                [rowClass]="stopRowClass"
                actionsDisplay="buttons"
                emptyMessage="Tu ruta no tiene paradas."
                emptyIcon="map-pin"
                (rowClick)="openStopDetail($event)"
              ></app-responsive-data-view>
            </app-card>
          }
        } @else if (!loadErrorMessage()) {
          <!-- Sin ruta activa (QUI-660 r5: no convive con el aviso de fallo de carga) -->
          <app-empty-state
            icon="truck"
            title="No tienes una ruta activa"
            description="Toma pedidos disponibles para armar tu ruta y empezar a repartir."
            actionButtonText="Ir a pedidos disponibles"
            actionButtonIcon="package"
            [showActionButton]="true"
            (actionClick)="goToPool()"
          ></app-empty-state>
        }
      </div>
    </div>

    <!-- Modales (compuestos TAL CUAL desde el lado admin) -->
    @if (settleStopSig(); as s) {
      <app-stop-settle-modal
        [stop]="s"
        [grandTotal]="+(s.dispatch_note?.grand_total || 0)"
        [isPrepaid]="!!s.is_prepaid"
        (close)="settleStopSig.set(null)"
        (submitted)="onSettle($event)"
      ></app-stop-settle-modal>
    }

    @if (releaseStopSig(); as s) {
      <app-stop-release-modal
        [stop]="s"
        (close)="releaseStopSig.set(null)"
        (submitted)="onRelease($event)"
      ></app-stop-release-modal>
    }

    @if (showCloseModal() && route()) {
      <app-planilla-close-modal
        [route]="route()!"
        (close)="showCloseModal.set(false)"
        (submitted)="onClose($event)"
      ></app-planilla-close-modal>
    }

    @if (detailStop(); as s) {
      <app-stop-detail-modal
        [stop]="s"
        [note]="detailNote()"
        [loading]="detailLoading()"
        [addressSaveFn]="detailAddressSaveFn()"
        (close)="closeStopDetail()"
        (goToNote)="closeStopDetail()"
        (refresh)="onStopDetailRefresh()"
      ></app-stop-detail-modal>
    }

    <app-route-serials></app-route-serials>
  `,
  styles: [
    `
      /* ── Hero "Resumen del recorrido": gradiente de marca tokenizado ──
         Usa --color-primary-rgb / --color-secondary-rgb (ThemeService los
         recalcula por tienda → white-label correcto). */
      .route-hero {
        position: relative;
        overflow: hidden;
        border-radius: 1rem;
        padding: 1.15rem 1.15rem 1.25rem;
        color: #ffffff;
        background: var(--dark-hero, linear-gradient(
          135deg,
          rgb(var(--vx-neon, 46, 204, 113)) 0%,
          rgb(var(--color-secondary-rgb, 47, 111, 78)) 60%,
          color-mix(in srgb, rgb(var(--color-secondary-rgb, 47, 111, 78)) 68%, black) 100%
        ));
        border: 1px solid rgba(var(--vx-mint, 161, 244, 217), 0.28);
        box-shadow:
          0 16px 34px -14px rgba(var(--color-secondary-rgb, 47, 111, 78), 0.6),
          0 0 30px -6px rgba(var(--vx-neon, 46, 204, 113), 0.45);
      }
      /* Auroras neón que derivan lento detrás del contenido (capa "AI Style").
         Recortadas por el overflow:hidden del hero; mix-blend screen para que
         solo aporten luz de marca (menta/neón), nunca oscurezcan. */
      .route-hero::before {
        content: '';
        position: absolute;
        inset: -30%;
        background:
          radial-gradient(
            32% 42% at 18% 20%,
            rgba(var(--vx-mint, 161, 244, 217), 0.55) 0%,
            transparent 70%
          ),
          radial-gradient(
            36% 46% at 82% 78%,
            rgba(var(--vx-neon, 46, 204, 113), 0.5) 0%,
            transparent 72%
          );
        mix-blend-mode: screen;
        pointer-events: none;
        animation: route-hero-aurora 12s ease-in-out infinite alternate;
      }
      @keyframes route-hero-aurora {
        0% {
          transform: translate3d(-4%, -3%, 0) scale(1);
          opacity: 0.85;
        }
        100% {
          transform: translate3d(5%, 4%, 0) scale(1.12);
          opacity: 1;
        }
      }
      .route-hero-blob {
        position: absolute;
        border-radius: 9999px;
        background: #ffffff;
        opacity: 0.1;
        filter: blur(30px);
        pointer-events: none;
      }
      .route-hero-blob--1 {
        width: 160px;
        height: 160px;
        top: -70px;
        right: -40px;
      }
      .route-hero-blob--2 {
        width: 120px;
        height: 120px;
        bottom: -60px;
        left: -30px;
        opacity: 0.08;
      }
      .route-hero-ghost {
        position: absolute;
        right: -18px;
        bottom: -22px;
        color: #ffffff;
        opacity: 0.14;
        pointer-events: none;
      }
      .route-hero-content {
        position: relative;
        z-index: 1;
      }
      /* Chips glass: translúcidos con blur sobre el gradiente. */
      .route-hero-chip {
        display: flex;
        flex-direction: column;
        gap: 3px;
        padding: 9px 11px;
        border-radius: 0.75rem;
        background: rgba(255, 255, 255, 0.15);
        border: 1px solid rgba(255, 255, 255, 0.25);
        backdrop-filter: blur(6px);
      }
      .route-hero-chip-label {
        font-size: 10.5px;
        font-weight: 600;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: var(--dark-on-strong, rgba(255, 255, 255, 0.8));
      }
      .route-hero-chip-value {
        font-size: 18px;
        font-weight: 800;
        line-height: 1.1;
        color: #ffffff;
      }
      .route-hero-payout {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-top: 0.85rem;
        padding-top: 0.75rem;
        border-top: 1px solid rgba(255, 255, 255, 0.22);
        font-size: 13px;
        color: rgba(255, 255, 255, 0.92);
      }

      /* Nota: el stepper (app-steps-line) ya usa el color de marca (primary)
         para el círculo activo + halo y los completados vía inline styles, así
         que no requiere restyle aquí (un ::ng-deep de clase no ganaría sobre
         los inline styles del componente). Se deja tal cual. */

      /* ── Cards de parada: barra de acento lateral por estado + botones más
         grandes. La clase stop-row--{status} viene de rowClass y se aplica al
         propio .item-card. Acotado a esta página; no toca item-list.scss. ── */
      :host ::ng-deep .item-card {
        position: relative;
        overflow: hidden;
      }
      :host ::ng-deep .item-card::before {
        content: '';
        position: absolute;
        top: 0;
        left: 0;
        bottom: 0;
        width: 3px;
        background: transparent;
        transition: background var(--transition-fast, 0.15s) ease;
      }
      :host ::ng-deep .item-card.stop-row--pending::before {
        background: #4b5563;
      }
      :host ::ng-deep .item-card.stop-row--in_progress::before {
        background: #ea580c;
      }
      :host ::ng-deep .item-card.stop-row--delivered::before {
        background: #16a34a;
      }
      :host ::ng-deep .item-card.stop-row--partial::before {
        background: #ca8a04;
      }
      :host ::ng-deep .item-card.stop-row--rejected::before {
        background: #dc2626;
      }
      :host ::ng-deep .item-card.stop-row--released::before {
        background: #9333ea;
      }
      :host ::ng-deep .footer-action-btn {
        width: 40px;
        height: 40px;
      }
    `,
  ],
})
export class RutaActivaPageComponent {
  private readonly serials = viewChild(RouteSerialsComponent);
  private readonly store = inject(ActiveRouteStore);
  private readonly repartosService = inject(RepartosService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);
  readonly publisher = inject(RoutePositionPublisherService);

  /** Última ruta cuya posición publica esta página (para detener al terminar). */
  private publishedRouteId: number | null = null;

  /**
   * Comparte la posición mientras la ruta está en curso (dispatched |
   * in_transit). No se detiene al destruir la página: el repartidor sigue
   * compartiendo con la app en otra pestaña del shell.
   */
  private readonly trackingEffect = effect(() => {
    const route = this.store.activeRoute();
    const live =
      !!route && (route.status === 'dispatched' || route.status === 'in_transit');
    untracked(() => {
      if (live && route) {
        this.publishedRouteId = route.id;
        // QUI-660: planilla asignada → `?route_id=`; ruta del pool → sin él.
        const routeId = this.store.selectedRouteId();
        this.publisher.start(route.id, (b) =>
          this.repartosService.publishMyRoutePositions(b, routeId),
        );
      } else if (
        this.publishedRouteId != null &&
        this.publisher.currentRouteId === this.publishedRouteId
      ) {
        this.publisher.stop();
        this.publishedRouteId = null;
      }
    });
  });

  // ── Estado leído del store (single source of truth) ────────────────────────
  readonly route = this.store.activeRoute;
  readonly stops = this.store.stops;
  readonly payout = this.store.payout;
  readonly loading = this.store.loading;
  // QUI-660 — planillas asignadas por la tienda.
  readonly assignedRoutes = this.store.assignedRoutes;
  readonly selectedRouteId = this.store.selectedRouteId;
  readonly hasPoolRoute = this.store.hasPoolRoute;
  readonly showRouteSelector = computed(() => this.assignedRoutes().length > 0);
  /** QUI-660 r3 — fallo al cargar la ruta o la lista de planillas. */
  readonly loadErrorMessage = computed(
    () => this.store.loadError() ?? this.store.assignedError(),
  );

  /** QUI-660 r3 — «Reintentar» del aviso de fallo de carga. */
  retryLoad(): void {
    this.store.retry();
  }

  // ── Estado local de la página ──────────────────────────────────────────────
  readonly actionLoading = signal(false);
  readonly settleStopSig = signal<DispatchRouteStop | null>(null);
  readonly releaseStopSig = signal<DispatchRouteStop | null>(null);
  readonly showCloseModal = signal(false);
  readonly detailStop = signal<DispatchRouteStop | null>(null);
  // Items 4+5 — remisión completa de la parada abierta (cliente/dirección/ítems)
  // + flag de carga mientras se resuelve `GET /store/carrier/route/stops/:id`.
  readonly detailNote = signal<DispatchNote | null>(null);
  readonly detailLoading = signal(false);

  /**
   * Saver de dirección en modo carrier para el `StopDetailModalComponent`.
   * Se recomputa SOLO cuando cambia la parada abierta; devuelve un closure que
   * persiste vía el endpoint carrier (`PATCH /store/carrier/route/stops/:id/address`,
   * resuelto por JWT). `null` cuando no hay parada abierta → el modal no muestra
   * el editor. Esto habilita "Editar dirección" en el repartidor sin el permiso
   * admin `store:dispatch_notes:update`.
   */
  readonly detailAddressSaveFn = computed<
    ((payload: DispatchNoteAddressPayload) => Observable<unknown>) | null
  >(() => {
    const stop = this.detailStop();
    if (!stop) return null;
    return (payload: DispatchNoteAddressPayload) =>
      this.repartosService.updateStopAddress(
        stop.id,
        payload,
        this.store.selectedRouteId(),
      );
  });

  ngOnInit(): void {
    // Resolución perezosa idempotente: si el shell ya cargó la ruta esto es un
    // no-op; si el carrier abrió `/repartos/ruta` directo, carga aquí.
    this.store.resolve();

    // Item 3a — al ABANDONAR una ruta CERRADA/ANULADA, limpiar el resumen del
    // store singleton para que la vista quede "sin ruta activa" al volver. Un
    // `clear()` resetea `resolved`, así el próximo `resolve()` re-consulta y el
    // backend devuelve `null` (una ruta cerrada ya no es activa). Si la ruta
    // sigue viva (draft/dispatched/in_transit) NO se limpia — se preserva.
    this.destroyRef.onDestroy(() => {
      const status = this.route()?.status;
      if (status === 'closed' || status === 'voided') {
        this.store.clear();
      }
    });
  }

  // ── Derivados de cabecera ───────────────────────────────────────────────────

  readonly headerSubtitle = computed(() => {
    const r = this.route();
    if (!r) return 'Tu recorrido de reparto';
    return r.route_number ? `Ruta ${r.route_number}` : 'Tu recorrido de reparto';
  });

  readonly headerBadgeColor = computed<StickyHeaderBadgeColor>(() => {
    switch (this.route()?.status) {
      case 'draft':
        return 'gray';
      case 'dispatched':
      case 'in_transit':
        return 'gray';
      case 'closed':
        return 'green';
      case 'voided':
        return 'red';
      default:
        return 'gray';
    }
  });

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    const r = this.route();
    if (!r) return [];
    const busy = this.actionLoading();
    const actions: StickyHeaderActionButton[] = [];

    if (r.status === 'draft') {
      const blocked = !this.canDispatch();
      actions.push({
        id: 'start',
        label: 'Iniciar recorrido',
        variant: 'primary',
        icon: 'truck',
        loading: busy,
        disabled: busy || blocked,
        title: blocked
          ? `Faltan direcciones de entrega en: ${this.stopsWithoutAddressLabel()}`
          : undefined,
      });
    }

    if (r.status === 'dispatched' || r.status === 'in_transit') {
      actions.push({
        id: 'close',
        label: 'Cerrar y cuadrar',
        variant: 'primary',
        icon: 'check-circle',
        loading: busy,
        disabled: busy,
      });
    }

    return actions;
  });

  onHeaderAction(actionId: string): void {
    if (actionId === 'start') this.startRoute();
    if (actionId === 'close') this.showCloseModal.set(true);
  }

  // ── Stepper de estado ───────────────────────────────────────────────────────

  private readonly STEPPER_FLOW: ReadonlyArray<{
    status: DispatchRouteStatus;
    label: string;
  }> = [
    { status: 'draft', label: 'Por iniciar' },
    { status: 'dispatched', label: 'Despachada' },
    { status: 'in_transit', label: 'En ruta' },
    { status: 'closed', label: 'Cerrada' },
  ];

  readonly stepperItems = computed<StepsLineItem[]>(() =>
    this.STEPPER_FLOW.map((s) => ({ label: s.label })),
  );

  readonly stepperCurrentIndex = computed<number>(() => {
    const s = this.route()?.status;
    const i = this.STEPPER_FLOW.findIndex((n) => n.status === s);
    return i < 0 ? 0 : i;
  });

  // ── Resumen ──────────────────────────────────────────────────────────────────

  readonly pendingCount = computed<number>(
    () =>
      this.stops().filter(
        (s) => s.status === 'pending' || s.status === 'in_progress',
      ).length,
  );

  readonly cardDueLabel = CARD_TERMINAL_DUE_LABEL;
  /** Lo que falta cobrar con datáfono, fuera del recaudo de la ruta. */
  readonly cardDueTotal = computed<number>(() =>
    this.stops().reduce((sum, s) => sum + stopCardTerminalDue(s), 0),
  );

  /** Pago estimado del carrier (durante la ruta) — numérico o null. */
  readonly payoutEstimated = computed<number | null>(() => {
    const raw = this.payout()?.estimated;
    return raw != null ? Number(raw) || 0 : null;
  });

  /** Pago ganado del carrier (tras cerrar) — numérico o null. */
  readonly payoutEarned = computed<number | null>(() => {
    const raw = this.payout()?.earned;
    return raw != null ? Number(raw) || 0 : null;
  });

  // ── Varianza de caja (panel de cierre) ──────────────────────────────────────

  readonly varianceClass = computed(() => {
    const v = Number(this.route()?.cash_variance || 0);
    if (v === 0) return 'bg-green-50 text-green-800 border border-green-200';
    if (v > 0) return 'bg-gray-50 text-gray-700 border border-gray-200';
    return 'bg-red-50 text-red-800 border border-red-200';
  });

  readonly varianceIcon = computed<string>(() => {
    const v = Number(this.route()?.cash_variance || 0);
    if (v === 0) return 'check-circle';
    if (v > 0) return 'arrow-up-circle';
    return 'alert-circle';
  });

  readonly varianceLabel = computed<string>(() => {
    const v = Number(this.route()?.cash_variance || 0);
    if (v === 0) return '(CUADRA)';
    if (v > 0) return '(SOBRA)';
    return '(FALTA)';
  });

  // ── Paradas: data-display (tabla desktop / tarjetas móvil) ──────────────────

  /** Estado de la parada → color hex del badge custom (7-char inline). */
  private readonly STOP_STATUS_COLORS: Record<string, string> = {
    pending: '#4b5563',
    in_progress: '#ea580c',
    delivered: '#16a34a',
    partial: '#ca8a04',
    rejected: '#dc2626',
    released: '#9333ea',
  };

  readonly stopColumns: TableColumn[] = [
    {
      key: 'stop_sequence',
      label: '#',
      width: '48px',
      align: 'center',
      priority: 1,
      transform: (value: any) => `#${value ?? ''}`,
    },
    {
      key: 'dispatch_note.dispatch_number',
      label: 'Remisión',
      priority: 1,
      transform: (_: any, row?: DispatchRouteStop) =>
        row?.dispatch_note?.dispatch_number || '—',
    },
    {
      key: 'dispatch_note.customer_name',
      label: 'Cliente',
      priority: 2,
      transform: (_: any, row?: DispatchRouteStop) =>
        row?.dispatch_note?.customer_name || '(Cliente)',
    },
    {
      key: 'dispatch_note.customer_address',
      label: 'Dirección',
      priority: 3,
      transform: (_: any, row?: DispatchRouteStop) =>
        row ? this.formatStopAddress(row) : '—',
    },
    {
      key: 'status',
      label: 'Estado',
      badge: true,
      priority: 1,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorMap: this.STOP_STATUS_COLORS,
      },
      transform: (value: any) => this.stopStatusLabel(String(value)),
    },
    {
      key: 'dispatch_note.grand_total',
      label: 'Total',
      align: 'right',
      priority: 1,
      transform: (_: any, row?: DispatchRouteStop) =>
        this.formatMoney(row?.dispatch_note?.grand_total),
    },
    {
      key: 'card_due_amount',
      label: CARD_TERMINAL_DUE_LABEL,
      align: 'right',
      priority: 1,
      transform: (_: any, row?: DispatchRouteStop) =>
        stopCardTerminalDue(row) > 0 ? this.formatMoney(stopCardTerminalDue(row)) : '—',
    },
  ];

  readonly stopActions: TableAction[] = [
    {
      label: 'Ver detalle',
      icon: 'eye',
      variant: 'ghost',
      action: (row: DispatchRouteStop) => this.openStopDetail(row),
    },
    {
      label: 'Entregar/Cobrar',
      icon: 'wallet',
      variant: 'primary',
      action: (row: DispatchRouteStop) => this.settleStopSig.set(row),
      show: (row: DispatchRouteStop) => this.canActOnStop(row),
    },
    {
      label: 'No entregada',
      icon: 'x-circle',
      variant: 'danger',
      action: (row: DispatchRouteStop) => this.releaseStopSig.set(row),
      show: (row: DispatchRouteStop) => this.canActOnStop(row),
    },
  ];

  readonly stopCardConfig: ItemListCardConfig = {
    titleKey: 'dispatch_note.dispatch_number',
    titleTransform: (item: DispatchRouteStop) =>
      `#${item.stop_sequence} · ${item.dispatch_note?.dispatch_number || '—'}`,
    subtitleTransform: (item: DispatchRouteStop) =>
      item.dispatch_note?.customer_name || '(Cliente)',
    noteTransform: (item: DispatchRouteStop) =>
      stopCardTerminalDue(item) > 0
        ? `${CARD_TERMINAL_DUE_LABEL}: ${this.formatMoney(stopCardTerminalDue(item))}`
        : null,
    avatarFallbackIcon: 'map-pin',
    avatarShape: 'square',
    badgeKey: 'status',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorMap: this.STOP_STATUS_COLORS,
    },
    badgeTransform: (value: any) => this.stopStatusLabel(String(value)),
    footerKey: 'dispatch_note.grand_total',
    footerLabel: 'Total',
    footerStyle: 'prominent',
    footerTransform: (_: any, item?: DispatchRouteStop) =>
      this.formatMoney(item?.dispatch_note?.grand_total),
    detailKeys: [
      {
        key: 'dispatch_note.customer_address',
        label: 'Dirección',
        icon: 'map-pin',
        transform: (_: any, item?: DispatchRouteStop) =>
          item ? this.formatStopAddress(item) : '—',
      },
      {
        key: 'collected_amount',
        label: 'Recaudado',
        icon: 'banknote',
        transform: (value: any) =>
          Number(value) > 0 ? this.formatMoney(value) : '—',
      },
    ],
  };

  /** Paradas del store, expuestas como filas del data-view. */
  readonly stopRows = computed<DispatchRouteStop[]>(() => this.stops());

  /**
   * Clase CSS por card de parada según su estado — pinta la barra de acento
   * lateral (ver `styles`). Arrow property para preservar `this` al pasarla
   * como `[rowClass]` al data-view.
   */
  readonly stopRowClass = (item: DispatchRouteStop): string =>
    `stop-row--${item.status}`;

  // ── Acciones de ruta ──────────────────────────────────────────────────────

  /**
   * QUI-660 r4 — guarda de las acciones de ruta: si la ruta en pantalla no es
   * la seleccionada (cargando tras cambiar de planilla o falló la carga), no
   * se llama al API y se avisa de forma neutra.
   */
  private ensureSelectedRouteLoaded(): boolean {
    if (this.store.selectedRouteReady()) return true;
    this.toast.info('Espera a que cargue la ruta y vuelve a intentar.');
    return false;
  }

  /** `draft` → inicia el recorrido (dispatch). Gateado por dirección de parada. */
  startRoute(item_serials?: ConfirmDispatchNoteItemSerialsDto[]): void {
    if (!this.ensureSelectedRouteLoaded()) return;
    const missing = this.stopsWithoutAddress();
    if (missing.length > 0) {
      this.toast.error(
        `No puedes iniciar: faltan direcciones de entrega en ${this.stopsWithoutAddressLabel()}`,
      );
      return;
    }
    this.actionLoading.set(true);
    this.repartosService
      .dispatchRoute(this.store.selectedRouteId(), item_serials)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (route) => {
          this.actionLoading.set(false);
          this.store.refresh();
          this.toast.success('Recorrido iniciado');
          warnUnprintedTickets(this.toast, route?.unprinted_ticket_orders);
          // Al iniciar ruta, salta al mapa para que el conductor vea por dónde ir
          // (el mapa es la vista útil ahora; el trazo por calles lo trae route-map-view).
          this.router.navigate(['/repartos/mapa']);
        },
        error: (e) => {
          this.actionLoading.set(false);
          if (this.serials()?.ask(e?.original, (s) => this.startRoute(s))) return;
          this.toast.error(e?.message || 'No se pudo iniciar el recorrido');
        },
      });
  }

  onSettle(dto: SettleStopDto): void {
    const stop = this.settleStopSig();
    if (!stop) return;
    if (!this.ensureSelectedRouteLoaded()) return;
    this.actionLoading.set(true);
    this.repartosService
      .settleStop(stop.id, dto, this.store.selectedRouteId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.actionLoading.set(false);
          this.settleStopSig.set(null);
          this.store.refresh();
          this.toast.success('Parada liquidada');
        },
        error: (e) => {
          this.actionLoading.set(false);
          this.toast.error(e?.message || 'No se pudo liquidar la parada');
        },
      });
  }

  onRelease(dto: ReleaseStopDto): void {
    const stop = this.releaseStopSig();
    if (!stop) return;
    if (!this.ensureSelectedRouteLoaded()) return;
    this.actionLoading.set(true);
    this.repartosService
      .releaseStop(stop.id, dto, this.store.selectedRouteId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.actionLoading.set(false);
          this.releaseStopSig.set(null);
          this.store.refresh();
          this.toast.success('Parada liberada');
        },
        error: (e) => {
          this.actionLoading.set(false);
          this.toast.error(e?.message || 'No se pudo liberar la parada');
        },
      });
  }

  onClose(dto: CloseDispatchRouteDto): void {
    if (!this.ensureSelectedRouteLoaded()) return;
    this.actionLoading.set(true);
    this.repartosService
      .closeRoute(dto, this.store.selectedRouteId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.actionLoading.set(false);
          this.showCloseModal.set(false);
          // El endpoint devuelve la ruta cerrada + payout ganado, pero no las
          // paradas; una ruta cerrada ya no es "activa", así que un refresh
          // devolvería null. Se aplica el resultado directo al store para que
          // el panel de cierre read-only lo renderice (variance vive en la ruta).
          this.store.set({
            route: result.route,
            stops: this.stops(),
            payout: result.payout,
          });
          this.toast.success('Ruta cerrada y cuadrada');
          // QUI-660 (P3-6): la planilla cerrada deja de estar activa; quitar su
          // chip del selector sin perder el resumen de cierre en pantalla.
          this.store.refreshAssigned({ keepSelection: true });
        },
        error: (e) => {
          this.actionLoading.set(false);
          if (this.serials()?.ask(e?.original, (s) => this.onClose({ ...dto, item_serials: s }))) return;
          this.toast.error(e?.message || 'No se pudo cerrar la ruta');
        },
      });
  }

  openStopDetail(stop: DispatchRouteStop): void {
    // Abre el modal de inmediato con el resumen que ya trae la parada; en
    // paralelo resuelve la remisión COMPLETA (ítems + cliente + dirección) para
    // alimentar `[note]`. Mientras llega, el modal muestra el skeleton de carga.
    this.detailStop.set(stop);
    this.detailNote.set(null);
    this.detailLoading.set(true);
    this.repartosService
      .getStopDetail(stop.id, this.store.selectedRouteId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (note) => {
          this.detailNote.set(note);
          this.detailLoading.set(false);
        },
        error: (e) => {
          this.detailLoading.set(false);
          this.toast.error(
            e?.message || 'No se pudo cargar el detalle de la parada',
          );
        },
      });
  }

  /** Cierra el modal de detalle y limpia su estado transitorio. */
  closeStopDetail(): void {
    this.detailStop.set(null);
    this.detailNote.set(null);
    this.detailLoading.set(false);
  }

  /**
   * Tras guardar la dirección en el editor inline: refresca la ruta activa (por
   * si cambiaron coordenadas/orden de paradas) y recarga el detalle abierto para
   * que el modal muestre el snapshot recién persistido.
   */
  onStopDetailRefresh(): void {
    this.store.refresh();
    const stop = this.detailStop();
    if (stop) {
      this.openStopDetail(stop);
    }
  }

  /** QUI-660 — cambiar entre mi ruta del pool (null) y una planilla asignada. */
  selectRoute(routeId: number | null): void {
    this.store.select(routeId);
  }

  goToPool(): void {
    this.router.navigate(['/repartos/pool']);
  }

  // ── Reglas de estado de parada ──────────────────────────────────────────────

  /** Parada accionable: ruta en curso y parada no finalizada. */
  canActOnStop(stop: DispatchRouteStop): boolean {
    const rs = this.route()?.status;
    return (
      (rs === 'dispatched' || rs === 'in_transit') &&
      !['delivered', 'released', 'rejected', 'partial'].includes(stop.status)
    );
  }

  // ── Dirección de entrega (GATE de despacho) ─────────────────────────────────

  private resolveStopAddress(
    stop: DispatchRouteStop,
  ): DispatchDeliveryAddress | null {
    const note = stop.dispatch_note;
    return note?.customer_address ?? note?.order?.shipping_address_snapshot ?? null;
  }

  /** Mirror del gate backend `DISPATCH_ROUTE_STOP_NO_ADDRESS` (line1 presente). */
  private stopHasAddress(stop: DispatchRouteStop): boolean {
    const a = this.resolveStopAddress(stop);
    if (!a) return false;
    const line1 = a.address_line1 ?? a.line1 ?? a.address;
    return typeof line1 === 'string' && line1.trim().length > 0;
  }

  formatStopAddress(stop: DispatchRouteStop): string {
    const a = this.resolveStopAddress(stop);
    if (!a) return '—';
    const parts = [a.address_line1 ?? a.line1 ?? a.address, a.city, a.state_province]
      .map((p) => (typeof p === 'string' ? p.trim() : ''))
      .filter((p) => p.length > 0);
    return parts.length > 0 ? parts.join(', ') : '—';
  }

  /** Paradas deliverables sin dirección (bloquean el inicio del recorrido). */
  readonly stopsWithoutAddress = computed<DispatchRouteStop[]>(() =>
    this.stops().filter(
      (s) =>
        s.status !== 'released' &&
        s.status !== 'rejected' &&
        !this.stopHasAddress(s),
    ),
  );

  readonly stopsWithoutAddressLabel = computed<string>(() =>
    this.stopsWithoutAddress()
      .map((s) => s.dispatch_note?.dispatch_number || `#${s.dispatch_note_id}`)
      .join(', '),
  );

  /** True si la ruta se puede iniciar (draft sin paradas sin dirección). */
  readonly canDispatch = computed<boolean>(() => {
    const r = this.route();
    if (!r || r.status !== 'draft') return true;
    return this.stopsWithoutAddress().length === 0;
  });

  // ── Helpers de presentación ──────────────────────────────────────────────────

  statusLabel(s: string): string {
    const map: Record<string, string> = {
      draft: 'Por iniciar',
      dispatched: 'Despachada',
      in_transit: 'En ruta',
      closed: 'Cerrada',
      voided: 'Anulada',
    };
    return map[s] || s;
  }

  stopStatusLabel(s: string): string {
    const map: Record<string, string> = {
      pending: 'Pendiente',
      in_progress: 'En curso',
      delivered: 'Entregada',
      partial: 'Parcial',
      rejected: 'Rechazada',
      released: 'Liberada',
    };
    return map[s] || s;
  }

  /** Formatea dinero (Decimal string o number) con el servicio de moneda. */
  formatMoney(value: unknown): string {
    const num = typeof value === 'string' ? parseFloat(value) : Number(value);
    return this.currencyService.format(Number(num) || 0);
  }
}
