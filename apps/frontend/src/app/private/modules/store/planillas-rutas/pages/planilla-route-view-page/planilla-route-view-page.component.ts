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
import { NgTemplateOutlet } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { PlanillasRutasService } from '../../services/planillas-rutas.service';
import { RouteTrackingService, RouteTrackingWatch } from '../../services/route-tracking.service';
import {
  RoutePositionPublisherService,
  dispatchByOtherWarning,
} from '../../services/route-position-publisher.service';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { RouteOptimizerService, GeoStop } from '../../services/route-optimizer.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import {
  StickyHeaderActionButton,
  StickyHeaderBadgeColor,
  StickyHeaderComponent,
} from '../../../../../../shared/components/sticky-header/sticky-header.component';
import {
  MapViewComponent,
  MapMarker,
  LatLng,
} from '../../../../../../shared/components/map-view/map-view.component';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DispatchNotesService } from '../../../dispatch-notes/services/dispatch-notes.service';
import {
  ConfirmDispatchNoteItemSerialsDto,
  DispatchNote,
} from '../../../dispatch-notes/interfaces/dispatch-note.interface';
import { CARD_TERMINAL_DUE_LABEL, stopCardTerminalDue } from '../../utils/card-terminal-due.util';
import { RouteSerialsComponent } from '../../components/route-serials/route-serials.component';
import { StopSettleModalComponent } from '../../components/stop-settle-modal/stop-settle-modal.component';
import { StopReleaseModalComponent } from '../../components/stop-release-modal/stop-release-modal.component';
import { StopDetailModalComponent } from '../../components/stop-detail-modal/stop-detail-modal.component';
import {
  DispatchDeliveryAddress,
  DispatchRoute,
  DispatchRouteStop,
  MapStop,
  MapStopsResponse,
  ReleaseStopDto,
  SettleStopDto,
} from '../../interfaces/planilla.interface';
import {
  RoutePosition,
  RouteTrackingSnapshot,
} from '../../interfaces/route-tracking.interface';

const NEXT_COLOR = '#7c3aed';
const SELECTED_COLOR = '#0284c7';
const LIVE_THRESHOLD_S = 90;

const STOP_BADGE: Record<string, { label: string; cls: string }> = {
  pending: { label: 'Pendiente', cls: 'bg-gray-100 text-gray-700' },
  in_progress: { label: 'En curso', cls: 'bg-blue-100 text-blue-700' },
  delivered: { label: 'Entregada', cls: 'bg-green-100 text-green-700' },
  partial: { label: 'Parcial', cls: 'bg-yellow-100 text-yellow-800' },
  rejected: { label: 'Rechazada', cls: 'bg-red-100 text-red-700' },
  released: { label: 'Liberada', cls: 'bg-purple-100 text-purple-700' },
};

const ROUTE_STATUS_LABEL: Record<string, string> = {
  draft: 'Borrador',
  dispatched: 'Despachada',
  in_transit: 'En tránsito',
  closed: 'Cerrada',
  voided: 'Anulada',
};

/**
 * Full "recorrido" view of a dispatch route: map + stop list (+ fullscreen),
 * live tracking of the responsible (spectators never use geolocation).
 */
@Component({
  selector: 'app-planilla-route-view-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    NgTemplateOutlet,
    IconComponent,
    ButtonComponent,
    StickyHeaderComponent,
    MapViewComponent,
    CurrencyPipe,
    StopSettleModalComponent,
    StopReleaseModalComponent,
    StopDetailModalComponent,
    RouteSerialsComponent,
  ],
  host: {
    class: 'block',
    '(document:keydown.escape)': 'onEscape()',
  },
  template: `
    <!-- Reusable stop list (side panel and fullscreen floating panel) -->
    <ng-template #stopsList>
      <div class="flex min-h-0 flex-1 flex-col gap-3">
        <div class="grid shrink-0 grid-cols-3 gap-2">
          <div class="rounded-lg border border-border bg-bg px-2 py-2 text-center">
            <p class="text-[10px] font-semibold uppercase tracking-wide text-text-secondary">Entregadas</p>
            <p class="mt-0.5 text-sm font-bold tabular-nums text-text-primary">{{ deliveredCount() }}/{{ rows().length }}</p>
          </div>
          <div class="rounded-lg border border-border bg-bg px-2 py-2 text-center">
            <p class="text-[10px] font-semibold uppercase tracking-wide text-text-secondary">Por cobrar</p>
            <p class="mt-0.5 truncate text-sm font-bold tabular-nums text-amber-700">{{ toCollectTotal() | currency }}</p>
          </div>
          <div class="rounded-lg border border-border bg-bg px-2 py-2 text-center">
            <p class="text-[10px] font-semibold uppercase tracking-wide text-text-secondary">Recaudado</p>
            <p class="mt-0.5 truncate text-sm font-bold tabular-nums text-green-700">{{ collectedTotal() | currency }}</p>
          </div>
        </div>

        @if (canReorder()) {
          <div class="shrink-0">
            @if (confirmingOptimal()) {
              <div class="space-y-3 rounded-lg border border-primary-200 bg-primary-50 p-3 text-sm text-text-primary">
                <p>¿Aplicar el orden óptimo a {{ optimizedPending().length }} paradas pendientes? Esto reordenará las paradas.</p>
                <div class="grid grid-cols-2 gap-2">
                  <app-button variant="outline" size="sm" [fullWidth]="true" customClasses="!h-11 sm:!h-9" [disabled]="reordering()" (clicked)="confirmingOptimal.set(false)">Cancelar</app-button>
                  <app-button variant="primary" size="sm" [fullWidth]="true" customClasses="!h-11 sm:!h-9" [loading]="reordering()" (clicked)="applyOptimalOrder()">Confirmar orden</app-button>
                </div>
              </div>
            } @else {
              <app-button
                variant="outline"
                size="sm"
                [fullWidth]="true"
                customClasses="!h-11 sm:!h-9"
                [disabled]="optimizedPending().length < 2 || reordering()"
                (clicked)="confirmingOptimal.set(true)"
              >
                <app-icon slot="icon" name="navigation" [size]="16"></app-icon>
                Aplicar orden óptimo
              </app-button>
            }
          </div>
        }

        <ul class="-mx-1 min-h-0 flex-1 space-y-2 overflow-y-auto px-1 pb-1">
          @for (row of rows(); track row.stop.id; let i = $index; let first = $first; let last = $last) {
            @let selected = selectedStopId() === row.stop.id;
            @let terminal = row.stop.status === 'delivered' || row.stop.status === 'partial' || row.stop.status === 'released' || row.stop.status === 'rejected';
            <li
              class="cursor-pointer rounded-xl border bg-surface p-3 transition-shadow hover:shadow-md"
              [class.border-primary-500]="selected"
              [class.ring-2]="selected"
              [class.ring-primary-500]="selected"
              [class.shadow-sm]="row.isNext && !selected"
              [class.border-border]="!selected && !row.isNext"
              [style.border-color]="row.isNext && !selected ? nextColor : null"
              (click)="selectStop(row.stop.id)"
            >
              <div class="flex items-start gap-3">
                <span
                  class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-bold tabular-nums"
                  [class.bg-primary-600]="!row.isNext && !terminal"
                  [class.text-white]="!terminal"
                  [class.bg-gray-100]="terminal"
                  [class.text-gray-500]="terminal"
                  [style.background]="row.isNext ? nextColor : null"
                >{{ row.stop.stop_sequence }}</span>

                <div class="min-w-0 flex-1">
                  <p class="truncate text-sm font-semibold text-text-primary">{{ row.customer }}</p>
                  <p class="mt-0.5 flex items-start gap-1 text-xs text-text-secondary">
                    <app-icon name="map-pin" [size]="12" class="mt-0.5 shrink-0"></app-icon>
                    <span class="line-clamp-2">{{ row.address }}</span>
                  </p>
                </div>

                <button
                  type="button"
                  class="-mr-1 -mt-1 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-gray-100 hover:text-text-primary sm:h-9 sm:w-9"
                  aria-label="Ver detalle"
                  title="Ver detalle"
                  (click)="$event.stopPropagation(); openDetail(row.stop)"
                >
                  <app-icon name="eye" [size]="16"></app-icon>
                </button>
              </div>

              <div class="mt-2 flex items-center justify-between gap-2 pl-11">
                <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span class="rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide" [class]="row.badge.cls">{{ row.badge.label }}</span>
                  @if (row.isNext) {
                    <span class="rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white" [style.background]="nextColor">Próxima</span>
                  }
                </div>
                @if (row.toCollect > 0) {
                  <p class="shrink-0 text-right text-xs text-text-secondary">
                    Por cobrar <span class="block text-sm font-bold tabular-nums text-text-primary">{{ row.toCollect | currency }}</span>
                  </p>
                } @else if (row.cardDue > 0) {
                  <p class="shrink-0 text-right text-xs font-medium text-amber-800">
                    {{ cardDueLabel }} <span class="block text-sm font-bold tabular-nums">{{ row.cardDue | currency }}</span>
                  </p>
                } @else if (row.total > 0) {
                  <p class="shrink-0 text-right text-xs text-text-secondary">
                    Total <span class="block text-sm font-semibold tabular-nums text-text-primary">{{ row.total | currency }}</span>
                  </p>
                }
              </div>

              @if (canReorder() || row.canAct) {
                <div class="mt-3 flex items-center gap-2 border-t border-border pt-3">
                  @if (canReorder()) {
                    <div class="flex shrink-0 gap-1">
                      <button type="button" class="inline-flex h-11 w-11 items-center justify-center rounded-lg border border-border text-text-secondary hover:bg-gray-50 disabled:opacity-30 sm:h-9 sm:w-9" [disabled]="first || reordering()" (click)="$event.stopPropagation(); move(i, -1)" aria-label="Subir parada" title="Subir parada">
                        <app-icon name="arrow-up" [size]="16"></app-icon>
                      </button>
                      <button type="button" class="inline-flex h-11 w-11 items-center justify-center rounded-lg border border-border text-text-secondary hover:bg-gray-50 disabled:opacity-30 sm:h-9 sm:w-9" [disabled]="last || reordering()" (click)="$event.stopPropagation(); move(i, 1)" aria-label="Bajar parada" title="Bajar parada">
                        <app-icon name="arrow-down" [size]="16"></app-icon>
                      </button>
                    </div>
                  }
                  @if (row.canAct) {
                    <div class="grid min-w-0 flex-1 auto-cols-fr grid-flow-col gap-2">
                      @if (row.stop.status === 'pending') {
                        <button type="button" class="inline-flex h-11 min-w-0 items-center justify-center gap-1 rounded-lg border border-border px-2 text-xs font-medium text-text-primary hover:bg-gray-50 disabled:opacity-50 sm:h-9" [disabled]="actionLoading()" (click)="$event.stopPropagation(); startStop(row.stop)">
                          <app-icon name="play" [size]="14" class="shrink-0"></app-icon><span class="truncate">Iniciar</span>
                        </button>
                      }
                      <button type="button" class="inline-flex h-11 min-w-0 items-center justify-center gap-1 rounded-lg bg-primary-600 px-2 text-xs font-semibold text-white hover:bg-primary-700 sm:h-9" (click)="$event.stopPropagation(); settleStop.set(row.stop)">
                        <app-icon name="wallet" [size]="14" class="shrink-0"></app-icon><span class="truncate">Liquidar</span>
                      </button>
                      <button type="button" class="inline-flex h-11 min-w-0 items-center justify-center gap-1 rounded-lg border border-red-200 px-2 text-xs font-medium text-red-700 hover:bg-red-50 sm:h-9" (click)="$event.stopPropagation(); releaseStop.set(row.stop)">
                        <app-icon name="x-circle" [size]="14" class="shrink-0"></app-icon><span class="truncate">Liberar</span>
                      </button>
                    </div>
                  }
                </div>
              }
            </li>
          } @empty {
            <li class="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border px-4 py-10 text-center">
              <span class="flex h-11 w-11 items-center justify-center rounded-full bg-gray-100 text-text-secondary">
                <app-icon name="map-pin" [size]="20"></app-icon>
              </span>
              <p class="text-sm font-medium text-text-primary">Esta ruta no tiene paradas.</p>
            </li>
          }
        </ul>
      </div>
    </ng-template>

    <div class="flex flex-col lg:h-[calc(100dvh-6rem)]">
      <app-sticky-header
        [title]="headerTitle()"
        subtitle="Recorrido de la ruta"
        icon="navigation"
        [showBackButton]="true"
        [backRoute]="backRoute()"
        [badgeText]="routeStatusLabel()"
        [badgeColor]="headerBadgeColor()"
        [actions]="headerActions()"
        (actionClicked)="onHeaderAction($event)"
      ></app-sticky-header>

      @if (loading()) {
        <div class="grid min-h-0 flex-1 gap-3 p-3 md:gap-4 md:p-4 lg:grid-cols-12" aria-busy="true">
          <div class="flex h-[42vh] min-h-[260px] animate-pulse items-center justify-center gap-2 rounded-xl border border-border bg-gray-100 text-text-secondary lg:col-span-7 lg:h-auto xl:col-span-8">
            <app-icon name="loader-2" [size]="18" [spin]="true"></app-icon>
            <span class="text-sm">Cargando recorrido…</span>
          </div>
          <div class="space-y-2 rounded-xl border border-border bg-surface p-3 lg:col-span-5 xl:col-span-4">
            @for (s of [1, 2, 3]; track s) {
              <div class="h-24 animate-pulse rounded-xl bg-gray-100"></div>
            }
          </div>
        </div>
      } @else if (error()) {
        <div class="p-3 md:p-4">
          <div class="mx-auto flex max-w-lg flex-col items-center gap-3 rounded-xl border border-red-200 bg-surface px-6 py-10 text-center shadow-sm">
            <span class="flex h-12 w-12 items-center justify-center rounded-full bg-red-50 text-red-600">
              <app-icon name="alert-triangle" [size]="22"></app-icon>
            </span>
            <div>
              <p class="text-base font-semibold text-text-primary">No se pudo cargar la ruta</p>
              <p class="mt-1 text-sm text-text-secondary">{{ error() }}</p>
            </div>
            <app-button variant="outline" size="sm" customClasses="!h-11 sm:!h-9" (clicked)="backToDetail()">
              <app-icon slot="icon" name="arrow-left" [size]="16"></app-icon>
              Volver al detalle
            </app-button>
          </div>
        </div>
      } @else if (route(); as r) {
        <div class="flex min-h-0 flex-1 flex-col gap-3 p-3 md:gap-4 md:p-4">
          <!-- Route summary -->
          <section class="grid shrink-0 grid-cols-2 gap-x-4 gap-y-3 rounded-xl border border-border bg-surface p-3 shadow-sm md:grid-cols-4 md:p-4">
            <div class="flex min-w-0 flex-col gap-1">
              <span class="text-[11px] font-semibold uppercase tracking-wide text-text-secondary">Estado</span>
              <span class="w-fit rounded-full bg-primary-100 px-2.5 py-0.5 text-xs font-semibold text-primary-700">{{ routeStatusLabel() }}</span>
            </div>
            <div class="flex min-w-0 flex-col gap-1">
              <span class="text-[11px] font-semibold uppercase tracking-wide text-text-secondary">Vehículo</span>
              <span class="truncate text-sm font-semibold text-text-primary">{{ r.vehicle?.plate || '—' }}</span>
            </div>
            <div class="col-span-2 flex min-w-0 flex-col gap-1 md:col-span-1">
              <span class="text-[11px] font-semibold uppercase tracking-wide text-text-secondary">Encargado</span>
              <span class="truncate text-sm font-semibold text-text-primary">{{ responsibleLabel() }}</span>
            </div>
            <div class="col-span-2 flex min-w-0 flex-col gap-1 md:col-span-1">
              <span class="text-[11px] font-semibold uppercase tracking-wide text-text-secondary">Rastreo</span>
              <span class="inline-flex w-fit max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium" [class]="chip().cls">
                <app-icon [name]="chip().icon" [size]="12" class="shrink-0" [spin]="chip().icon === 'loader-2'"></app-icon>
                <span class="min-w-0">{{ chip().text }}</span>
              </span>
            </div>
          </section>

          @if (r.status === 'draft' && dispatchByOtherText(); as txt) {
            <div class="flex shrink-0 items-center gap-3 rounded-xl border border-border bg-surface px-4 py-3 text-sm text-text-secondary">
              <app-icon name="info" [size]="18" class="shrink-0 text-primary-600"></app-icon>
              <p class="min-w-0 flex-1">{{ txt }}</p>
            </div>
          }

          @if (needsLocationSync()) {
            <div class="flex shrink-0 flex-col gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-800 sm:flex-row sm:items-center">
              <div class="flex min-w-0 flex-1 items-start gap-3">
                <app-icon name="map-pin" [size]="18" class="mt-0.5 shrink-0 text-amber-600"></app-icon>
                <p class="min-w-0">
                  Esta ruta fue despachada por otro usuario y aún no rastrea tu recorrido.
                  Sincroniza tu ubicación para ver la ruta respecto a ti y que tu equipo pueda seguirte.
                </p>
              </div>
              <app-button variant="primary" size="sm" customClasses="!h-11 w-full sm:!h-9 sm:w-auto shrink-0" (clicked)="syncLocation()">
                <app-icon slot="icon" name="map-pin" [size]="16"></app-icon>
                Sincronizar mi ubicación
              </app-button>
            </div>
          }

          @if (isResponsible() && inProgress() && (publisher.state() === 'denied' || publisher.state() === 'unavailable')) {
            <div class="flex shrink-0 items-start gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-800">
              <app-icon name="alert-triangle" [size]="18" class="mt-0.5 shrink-0 text-amber-600"></app-icon>
              <p class="min-w-0">
                @if (publisher.state() === 'denied') {
                  Activa el permiso de ubicación del navegador para que tu equipo vea tu recorrido.
                } @else {
                  Este dispositivo o navegador no permite obtener tu ubicación (requiere HTTPS y GPS). Tu equipo no verá tu recorrido.
                }
              </p>
            </div>
          }

          <!-- Map + stops -->
          <div class="grid min-h-0 gap-3 md:gap-4 lg:flex-1 lg:grid-cols-12 lg:grid-rows-[minmax(0,1fr)]">
            <div
              [class]="fullscreen() ? 'fixed inset-0 z-[60] bg-surface' : 'relative h-[42vh] min-h-[260px] overflow-hidden rounded-xl border border-border bg-surface shadow-sm lg:col-span-7 lg:h-full xl:col-span-8'"
            >
              <div class="h-full min-h-0">
                <app-map-view
                  class="block h-full"
                  [markers]="markers()"
                  [route]="routeLine()"
                  [completedRoute]="completedLine()"
                  [origin]="origin()"
                  [userLocation]="userLocation()"
                  [fill]="true"
                  [readonly]="true"
                  (markerClick)="onMarkerClick($event)"
                ></app-map-view>
              </div>

              @if (fullscreen()) {
                <button type="button" class="absolute left-3 top-3 z-10 inline-flex h-11 items-center gap-1.5 rounded-full border border-border bg-surface px-4 text-sm font-semibold text-text-primary shadow-lg hover:bg-gray-50" (click)="exitFullscreen()" aria-label="Salir de pantalla completa">
                  <app-icon name="minimize" [size]="16"></app-icon> Salir
                </button>

                @if (panelCollapsed()) {
                  <button type="button" class="absolute inset-x-3 bottom-3 z-10 flex min-h-[52px] items-center justify-between gap-3 rounded-2xl border border-border bg-surface px-4 py-3 text-left shadow-xl lg:inset-x-auto lg:bottom-auto lg:right-4 lg:top-4 lg:w-[380px]" (click)="panelCollapsed.set(false)">
                    <span class="min-w-0 truncate text-sm font-semibold text-text-primary">
                      {{ rows().length }} paradas
                      @if (nextRow(); as n) {
                        <span class="font-normal text-text-secondary"> · próxima: {{ n.customer }}</span>
                      }
                    </span>
                    <app-icon name="chevron-up" [size]="18" class="shrink-0"></app-icon>
                  </button>
                } @else {
                  <div class="absolute inset-x-0 bottom-0 z-10 flex max-h-[60vh] flex-col gap-3 rounded-t-2xl border-t border-border bg-surface p-3 shadow-2xl lg:inset-x-auto lg:bottom-4 lg:right-16 lg:top-4 lg:max-h-none lg:w-[380px] lg:rounded-2xl lg:border">
                    <button type="button" class="flex h-11 shrink-0 items-center justify-between text-sm font-semibold text-text-primary" (click)="panelCollapsed.set(true)" aria-label="Colapsar paradas">
                      <span>Paradas ({{ rows().length }})</span>
                      <app-icon name="chevron-down" [size]="18"></app-icon>
                    </button>
                    <ng-container [ngTemplateOutlet]="stopsList"></ng-container>
                  </div>
                }
              }
            </div>

            @if (!fullscreen()) {
              <section class="flex min-h-0 flex-col gap-3 rounded-xl border border-border bg-surface p-3 shadow-sm lg:col-span-5 lg:overflow-hidden xl:col-span-4">
                <div class="flex shrink-0 items-center justify-between gap-2">
                  <h2 class="text-sm font-bold uppercase tracking-wider text-text-primary">Paradas</h2>
                  <span class="rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-semibold tabular-nums text-text-secondary">{{ rows().length }}</span>
                </div>
                <ng-container [ngTemplateOutlet]="stopsList"></ng-container>
              </section>
            }
          </div>
        </div>
      }
    </div>

    @if (settleStop(); as s) {
      <app-stop-settle-modal
        [stop]="s"
        [grandTotal]="+(s.dispatch_note?.grand_total || 0)"
        [isPrepaid]="!!s.is_prepaid"
        [pendingAmount]="s.pending_amount != null ? +s.pending_amount : null"
        [busy]="actionLoading()"
        (close)="settleStop.set(null)"
        (submitted)="onSettle($event)"
      ></app-stop-settle-modal>
    }
    @if (releaseStop(); as s) {
      <app-stop-release-modal
        [stop]="s"
        (close)="releaseStop.set(null)"
        (submitted)="onRelease($event)"
      ></app-stop-release-modal>
    }
    @if (detailStop(); as s) {
      <app-stop-detail-modal
        [stop]="s"
        [note]="detailNote()"
        [loading]="detailLoading()"
        (close)="closeDetail()"
        (goToNote)="goToNote($event)"
        (refresh)="reloadAll()"
      ></app-stop-detail-modal>
    }

    <app-route-serials></app-route-serials>
  `,
})
export class PlanillaRouteViewPageComponent {
  private readonly serials = viewChild(RouteSerialsComponent);
  private readonly service = inject(PlanillasRutasService);
  private readonly trackingService = inject(RouteTrackingService);
  private readonly optimizer = inject(RouteOptimizerService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly activatedRoute = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly authFacade = inject(AuthFacade);
  private readonly dispatchNotes = inject(DispatchNotesService);
  readonly publisher = inject(RoutePositionPublisherService);
  private readonly dialog = inject(DialogService);

  readonly nextColor = NEXT_COLOR;

  readonly routeId = signal(0);
  readonly route = signal<DispatchRoute | null>(null);
  readonly mapData = signal<MapStopsResponse | null>(null);
  readonly tracking = signal<RouteTrackingSnapshot | null>(null);
  readonly livePosition = signal<RoutePosition | null>(null);
  readonly trail = signal<RoutePosition[]>([]);
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly actionLoading = signal(false);
  readonly reordering = signal(false);
  readonly confirmingOptimal = signal(false);
  readonly selectedStopId = signal<number | null>(null);
  readonly fullscreen = signal(false);
  readonly panelCollapsed = signal(false);
  /** Bumped to hand map-view a fresh markers array (forces map.resize()). */
  private readonly resizeTick = signal(0);
  /** Clock refreshed every 5 s for the "hace Xs" label. */
  private readonly now = signal(Date.now());

  readonly settleStop = signal<DispatchRouteStop | null>(null);
  readonly releaseStop = signal<DispatchRouteStop | null>(null);
  readonly detailStop = signal<DispatchRouteStop | null>(null);
  readonly detailNote = signal<DispatchNote | null>(null);
  readonly detailLoading = signal(false);
  /** The tracking snapshot request failed (link state unknown). */
  private readonly trackingFailed = signal(false);
  /** The responsible pressed "Sincronizar mi ubicación" in this session. */
  private readonly syncRequested = signal(false);

  private watchHandle: RouteTrackingWatch | null = null;

  // ---------------------------------------------------------------- derived

  private readonly currentUserId = this.authFacade.userId;

  readonly routeStatusLabel = computed(
    () => ROUTE_STATUS_LABEL[this.route()?.status ?? ''] ?? '',
  );

  readonly backRoute = computed(() => ['/admin/orders/rutas', String(this.routeId())]);

  readonly headerTitle = computed(() => {
    const n = this.route()?.route_number;
    return n ? `Ruta ${n}` : 'Recorrido';
  });

  readonly headerBadgeColor = computed<StickyHeaderBadgeColor>(() => {
    switch (this.route()?.status) {
      case 'dispatched':
      case 'in_transit':
        return 'blue';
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
    const actions: StickyHeaderActionButton[] = [];
    if (r.status === 'draft') {
      actions.push({
        id: 'dispatch',
        label: 'Despachar',
        variant: 'primary',
        icon: 'send',
        loading: this.actionLoading(),
      });
    }
    actions.push({
      id: 'fullscreen',
      label: 'Pantalla completa',
      variant: 'outline',
      icon: 'maximize',
    });
    return actions;
  });

  readonly inProgress = computed(() => {
    const s = this.route()?.status;
    return s === 'dispatched' || s === 'in_transit';
  });

  /** D1: responsible user = driver_user_id when the primary driver is not external. */
  readonly responsibleUserId = computed<number | null>(() => {
    const r = this.route();
    if (!r || r.is_primary_driver_external || r.driver_user_id == null) return null;
    return r.driver_user_id;
  });

  readonly isResponsible = computed(() => {
    const id = this.responsibleUserId();
    return id != null && id === this.currentUserId();
  });

  readonly responsibleName = computed<string>(() => {
    const t = this.tracking()?.responsible?.name;
    if (t) return t;
    const u = this.route()?.driver_user;
    const name = [u?.first_name, u?.last_name].filter(Boolean).join(' ').trim();
    return name || 'Usuario';
  });

  readonly responsibleLabel = computed<string>(() => {
    const r = this.route();
    if (!r) return '';
    if (this.responsibleUserId() != null) return this.responsibleName();
    const ext = r.external_driver_name?.trim();
    return ext ? `Externo: ${ext}` : 'Sin encargado';
  });

  readonly trackingEnabled = computed(() => this.responsibleUserId() != null);

  /**
   * The responsible's journey is tracked when they dispatched the route
   * themselves, already synced (snapshot) or is sharing right now.
   */
  readonly responsibleLinked = computed(() => {
    const r = this.route();
    if (!r) return false;
    return (
      (r.dispatched_by_user_id != null &&
        r.dispatched_by_user_id === this.responsibleUserId()) ||
      this.tracking()?.is_responsible_linked === true ||
      this.syncRequested() ||
      // Already sharing for this route (e.g. synced from the detail page).
      (this.publisher.state() !== 'idle' &&
        this.publisher.currentRouteId === r.id)
    );
  });

  /** Responsible on a route dispatched by someone else, not yet synced. */
  readonly needsLocationSync = computed(
    () =>
      this.isResponsible() &&
      this.inProgress() &&
      (this.tracking() !== null || this.trackingFailed()) &&
      !this.responsibleLinked(),
  );

  readonly chip = computed<{ text: string; cls: string; icon: any }>(() => {
    const neutral = 'border-border bg-surface text-text-secondary';
    if (!this.trackingEnabled()) {
      return { text: 'Sin rastreo (encargado externo)', cls: neutral, icon: 'x-circle' };
    }
    if (this.isResponsible() && this.inProgress()) {
      switch (this.publisher.state()) {
        case 'active':
          return { text: 'Compartiendo tu ubicación', cls: 'border-green-200 bg-green-50 text-green-700', icon: 'radio' };
        case 'requesting':
          return { text: 'Solicitando ubicación…', cls: neutral, icon: 'loader-2' };
        case 'paused':
          return { text: 'Rastreo en pausa', cls: 'border-amber-200 bg-amber-50 text-amber-700', icon: 'alert-triangle' };
        case 'denied':
          return { text: 'Ubicación bloqueada', cls: 'border-red-200 bg-red-50 text-red-700', icon: 'alert-triangle' };
        case 'unavailable':
          return { text: 'Ubicación no disponible', cls: 'border-red-200 bg-red-50 text-red-700', icon: 'alert-triangle' };
        default:
          break;
      }
    }
    const status = this.route()?.status;
    if (status === 'draft') return { text: 'El rastreo inicia al despachar', cls: neutral, icon: 'radio' };
    const pos = this.livePosition();
    if (pos) {
      const ageS = Math.max(0, Math.round((this.now() - new Date(pos.recorded_at).getTime()) / 1000));
      const ago = this.formatAge(ageS);
      if (this.inProgress() && ageS <= LIVE_THRESHOLD_S) {
        return { text: `En vivo · hace ${ago}`, cls: 'border-green-200 bg-green-50 text-green-700', icon: 'radio' };
      }
      return { text: `Última señal · hace ${ago}`, cls: neutral, icon: 'radio' };
    }
    if (this.inProgress() && this.tracking() && !this.responsibleLinked()) {
      return { text: 'El encargado aún no sincroniza su ubicación', cls: neutral, icon: 'radio' };
    }
    return { text: 'Esperando ubicación del encargado', cls: neutral, icon: 'loader-2' };
  });

  /** Informative (non-blocking) note when the viewer is not the encargado. */
  readonly dispatchByOtherText = computed<string | null>(() => {
    const id = this.responsibleUserId();
    if (id != null && id !== this.currentUserId()) {
      return `Sin rastreo hasta que ${this.responsibleName()} sincronice su ubicación`;
    }
    return null;
  });

  readonly canReorder = computed(() => {
    const s = this.route()?.status;
    return s === 'draft' || s === 'dispatched';
  });

  private readonly sortedStops = computed<DispatchRouteStop[]>(() =>
    [...(this.route()?.stops ?? [])].sort((a, b) => a.stop_sequence - b.stop_sequence),
  );

  private readonly nextStopId = computed<number | null>(() => {
    if (!this.inProgress()) return null;
    const n = this.sortedStops().find((s) => s.status === 'pending' || s.status === 'in_progress');
    return n?.id ?? null;
  });

  readonly rows = computed(() => {
    const nextId = this.nextStopId();
    const canActRoute = this.inProgress();
    return this.sortedStops().map((stop) => {
      const terminal = ['delivered', 'released', 'rejected', 'partial'].includes(stop.status);
      const toCollect = this.amountToCollect(stop);
      return {
        stop,
        customer: stop.dispatch_note?.customer_name || '(Cliente)',
        address: this.formatAddress(stop),
        badge: STOP_BADGE[stop.status] ?? STOP_BADGE['pending'],
        total: Number(stop.dispatch_note?.grand_total || 0),
        toCollect,
        cardDue: stopCardTerminalDue(stop),
        isNext: stop.id === nextId,
        canAct: canActRoute && !terminal,
      };
    });
  });

  readonly cardDueLabel = CARD_TERMINAL_DUE_LABEL;

  readonly nextRow = computed(() => this.rows().find((r) => r.isNext) ?? null);

  readonly deliveredCount = computed(
    () => this.rows().filter((r) => r.stop.status === 'delivered' || r.stop.status === 'partial').length,
  );
  readonly toCollectTotal = computed(() => this.rows().reduce((a, r) => a + r.toCollect, 0));
  readonly collectedTotal = computed(() => Number(this.route()?.total_collected ?? 0));

  // -------------------------------------------------------------------- map

  readonly origin = computed<LatLng | null>(() => {
    const o = this.mapData()?.origin;
    return o ? { lat: o.lat, lng: o.lng } : null;
  });

  /** Position shown as the live dot: own GPS for the responsible, else tracked. */
  readonly userLocation = computed<LatLng | null>(() => {
    if (!this.trackingEnabled() || !this.inProgress()) return null;
    if (this.isResponsible()) {
      const own = this.publisher.lastLocal();
      if (own) return own;
    }
    const p = this.livePosition();
    return p ? { lat: p.lat, lng: p.lng } : null;
  });

  private readonly pendingGeo = computed<(GeoStop & { stop: MapStop })[]>(() =>
    (this.mapData()?.stops ?? []).map((s) => ({
      stopId: s.stopId,
      sequence: s.sequence,
      lat: s.lat,
      lng: s.lng,
      stop: s,
    })),
  );

  private readonly optimized = computed(() => {
    const start = this.userLocation() ?? this.origin();
    return this.optimizer.optimize(start, this.pendingGeo()).orderedStops as (GeoStop & {
      stop: MapStop;
    })[];
  });

  /** Located pending stops in optimized order (for "Aplicar orden óptimo"). */
  readonly optimizedPending = computed(() => this.optimized());

  readonly routeLine = computed<LatLng[]>(() => {
    const pts: LatLng[] = [];
    const start = this.userLocation() ?? this.origin();
    if (start) pts.push(start);
    for (const s of this.optimized()) pts.push({ lat: s.lat, lng: s.lng });
    return pts.length >= 2 ? pts : [];
  });

  readonly completedLine = computed<LatLng[]>(() => {
    const t = this.trail();
    if (t.length >= 2) return t.map((p) => ({ lat: p.lat, lng: p.lng }));
    return (this.mapData()?.delivered ?? []).map((s) => ({ lat: s.lat, lng: s.lng }));
  });

  /** Markers + the stop id each one represents (same order). */
  private readonly markerModel = computed(() => {
    this.resizeTick();
    const selected = this.selectedStopId();
    const nextId = this.nextStopId();
    const out: { marker: MapMarker; stopId: number }[] = [];
    for (const s of this.mapData()?.stops ?? []) {
      const color =
        s.stopId === selected ? SELECTED_COLOR : s.stopId === nextId ? NEXT_COLOR : undefined;
      out.push({
        stopId: s.stopId,
        marker: { lat: s.lat, lng: s.lng, label: String(s.sequence), color, state: s.status },
      });
    }
    for (const s of this.mapData()?.delivered ?? []) {
      out.push({
        stopId: s.stopId,
        marker: {
          lat: s.lat,
          lng: s.lng,
          label: '✓',
          color: s.stopId === selected ? SELECTED_COLOR : undefined,
          state: 'delivered',
        },
      });
    }
    return out;
  });

  readonly markers = computed<MapMarker[]>(() => this.markerModel().map((m) => m.marker));

  constructor() {
    const id = Number(this.activatedRoute.snapshot.paramMap.get('id'));
    this.routeId.set(id);

    const timer = setInterval(() => this.now.set(Date.now()), 5000);
    this.destroyRef.onDestroy(() => {
      clearInterval(timer);
      this.watchHandle?.close();
      this.watchHandle = null;
      // The publisher is NOT stopped here on purpose: the responsible keeps
      // sharing position while the route is in progress even if they leave
      // this page (it stops on 403/409 or when the route stops being active).
    });

    // Only the responsible, on an in-progress route they are linked to,
    // publishes position.
    effect(() => {
      const loaded = !!this.route();
      const run = this.isResponsible() && this.inProgress() && this.responsibleLinked();
      untracked(() => {
        if (run) this.publisher.start(this.routeId());
        else if (loaded && this.publisher.currentRouteId === this.routeId()) {
          this.publisher.stop();
        }
      });
    });

    this.reloadAll(true);
  }

  // ------------------------------------------------------------------- load

  reloadAll(initial = false): void {
    if (initial) this.loading.set(true);
    this.service
      .getOne(this.routeId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (r) => {
          this.route.set(r);
          this.loading.set(false);
          this.loadMap();
          if (initial) this.loadTracking(true);
        },
        error: (e: Error) => {
          this.loading.set(false);
          this.error.set(e?.message || 'Error al cargar la ruta');
        },
      });
  }

  private loadMap(): void {
    this.service
      .getMapStops(this.routeId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (m) => this.mapData.set(m),
        error: () => this.mapData.set({ origin: null, stops: [], delivered: [], unlocated: [] }),
      });
  }

  private loadTracking(openChannel = false): void {
    this.trackingService
      .getTracking(this.routeId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (t) => {
          this.trackingFailed.set(false);
          this.applySnapshot(t);
          if (openChannel && t.tracking_enabled) this.openChannel();
        },
        error: () => {
          /* tracking is optional: the route view works without it */
          this.trackingFailed.set(true);
        },
      });
  }

  private applySnapshot(t: RouteTrackingSnapshot): void {
    this.tracking.set(t);
    this.trail.set(t.trail ?? []);
    this.livePosition.set(t.last_position ?? null);
  }

  private openChannel(): void {
    if (this.watchHandle) return;
    // The responsible's own device already knows its position; it still listens
    // so the trail stays in sync, but never reads geolocation as a spectator.
    this.watchHandle = this.trackingService.watch(this.routeId(), {
      onPosition: (p) => {
        this.livePosition.set(p);
        this.trail.update((t) => [...t, p].slice(-500));
      },
      onSnapshot: (s) => this.applySnapshot(s),
    });
  }

  // ---------------------------------------------------------------- actions

  onHeaderAction(id: string): void {
    if (id === 'dispatch') this.dispatch();
    else if (id === 'fullscreen') this.enterFullscreen();
  }

  backToDetail(): void {
    this.router.navigate(['/admin/orders/rutas', this.routeId()]);
  }

  /** Starts sharing the responsible's location on a route dispatched by someone else. */
  syncLocation(): void {
    if (!this.isResponsible() || !this.inProgress()) return;
    this.syncRequested.set(true);
    // Called from the click so the browser ties the permission prompt to it.
    this.publisher.start(this.routeId());
    this.toast.success('Sincronizando tu ubicación con la ruta');
  }

  dispatch(): void {
    if (this.dispatchByOtherText() === null) {
      this.runDispatch();
      return;
    }
    void this.dialog
      .confirm({
        title: '¿Despachar la ruta?',
        message: dispatchByOtherWarning(this.responsibleName()),
        confirmText: 'Despachar',
        cancelText: 'Cancelar',
      })
      .then((confirmed) => {
        if (confirmed) this.runDispatch();
      });
  }

  private runDispatch(item_serials?: ConfirmDispatchNoteItemSerialsDto[]): void {
    this.actionLoading.set(true);
    this.service
      .dispatch(this.routeId(), item_serials)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (r) => {
          this.actionLoading.set(false);
          this.route.set(r);
          this.toast.success('Ruta despachada');
          if (this.isResponsible()) this.publisher.start(this.routeId());
          this.loadMap();
          this.loadTracking(true);
        },
        error: (e: Error) => {
          this.actionLoading.set(false);
          if (this.serials()?.ask(e, (s) => this.runDispatch(s))) return;
          this.toast.error(e?.message || 'Error al despachar la ruta');
        },
      });
  }

  startStop(stop: DispatchRouteStop): void {
    this.actionLoading.set(true);
    this.service
      .startStop(this.routeId(), stop.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.actionLoading.set(false);
          this.reloadAll();
        },
        error: (e: Error) => {
          this.actionLoading.set(false);
          this.toast.error(e?.message || 'Error al iniciar la parada');
        },
      });
  }

  onSettle(dto: SettleStopDto): void {
    const stop = this.settleStop();
    if (!stop) return;
    this.actionLoading.set(true);
    this.service
      .settleStop(this.routeId(), stop.id, dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.actionLoading.set(false);
          this.settleStop.set(null);
          this.toast.success('Parada liquidada');
          this.reloadAll();
        },
        error: (e: Error & { errorCode?: string | null }) => {
          this.actionLoading.set(false);
          if (
            e?.errorCode === 'DISPATCH_ROUTE_STOP_ALREADY_SETTLED' ||
            /ya est[aá] '(delivered|rejected|released)'/.test(e?.message || '')
          ) {
            // Already settled elsewhere / double submit: refresh, not an error.
            this.settleStop.set(null);
            this.toast.info('La parada ya estaba liquidada');
            this.reloadAll();
            return;
          }
          this.toast.error(e?.message || 'Error al liquidar la parada');
        },
      });
  }

  onRelease(dto: ReleaseStopDto): void {
    const stop = this.releaseStop();
    if (!stop) return;
    this.actionLoading.set(true);
    this.service
      .releaseStop(this.routeId(), stop.id, dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.actionLoading.set(false);
          this.releaseStop.set(null);
          this.toast.success('Parada liberada');
          this.reloadAll();
        },
        error: (e: Error) => {
          this.actionLoading.set(false);
          this.toast.error(e?.message || 'Error al liberar la parada');
        },
      });
  }

  openDetail(stop: DispatchRouteStop): void {
    this.detailStop.set(stop);
    this.detailNote.set(null);
    if (!stop.dispatch_note_id) return;
    this.detailLoading.set(true);
    this.dispatchNotes
      .getDispatchNote(stop.dispatch_note_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (n) => {
          this.detailNote.set(n);
          this.detailLoading.set(false);
        },
        error: () => this.detailLoading.set(false),
      });
  }

  closeDetail(): void {
    this.detailStop.set(null);
    this.detailNote.set(null);
    this.detailLoading.set(false);
  }

  goToNote(id: number): void {
    this.closeDetail();
    this.router.navigate(['/admin/orders/dispatch-notes', id]);
  }

  // ---------------------------------------------------------------- reorder

  /** Swap with the neighbour and persist the FULL renumbered sequence. */
  move(index: number, delta: -1 | 1): void {
    const list = [...this.sortedStops()];
    const j = index + delta;
    if (j < 0 || j >= list.length || this.reordering()) return;
    [list[index], list[j]] = [list[j], list[index]];
    this.persistOrder(list.map((s, i) => ({ stopId: s.id, sequence: i + 1 })), false);
  }

  applyOptimalOrder(): void {
    const optimal = this.optimizedPending();
    if (optimal.length < 2 || this.reordering()) return;
    const ids = new Set(optimal.map((o) => o.stopId));
    const queue = optimal.map((o) => o.stopId);
    // Keep every other stop in its slot; only slots held by located pending
    // stops are refilled in optimal order (no sequence collisions).
    const full = this.sortedStops().map((s) => (ids.has(s.id) ? queue.shift()! : s.id));
    this.persistOrder(full.map((stopId, i) => ({ stopId, sequence: i + 1 })), true);
  }

  private persistOrder(order: { stopId: number; sequence: number }[], fromOptimal: boolean): void {
    this.reordering.set(true);
    this.service
      .reorderStops(this.routeId(), order)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.reordering.set(false);
          this.confirmingOptimal.set(false);
          this.toast.success(fromOptimal ? 'Orden óptimo aplicado' : 'Orden de paradas actualizado');
          this.reloadAll();
        },
        error: (e: Error) => {
          this.reordering.set(false);
          this.toast.error(e?.message?.trim() || 'La ruta no admite reordenamiento en su estado actual');
        },
      });
  }

  // -------------------------------------------------------------- selection

  selectStop(id: number): void {
    this.selectedStopId.set(this.selectedStopId() === id ? null : id);
  }

  onMarkerClick(m: MapMarker): void {
    const hit =
      this.markerModel().find((x) => x.marker === m) ??
      this.markerModel().find(
        (x) => x.marker.lat === m.lat && x.marker.lng === m.lng && x.marker.label === m.label,
      );
    if (hit) this.selectedStopId.set(hit.stopId);
  }

  // ------------------------------------------------------------- fullscreen

  enterFullscreen(): void {
    this.fullscreen.set(true);
    this.panelCollapsed.set(window.matchMedia?.('(max-width: 1023px)').matches ?? false);
    this.refreshMapSize();
  }

  exitFullscreen(): void {
    this.fullscreen.set(false);
    this.refreshMapSize();
  }

  onEscape(): void {
    if (this.fullscreen() && !this.settleStop() && !this.releaseStop() && !this.detailStop()) {
      this.exitFullscreen();
    }
  }

  /** MapLibre needs a resize after the container changes; a fresh markers array triggers it. */
  private refreshMapSize(): void {
    setTimeout(() => this.resizeTick.update((n) => n + 1), 60);
  }

  // ---------------------------------------------------------------- helpers

  private formatAge(s: number): string {
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} min`;
    return `${Math.floor(m / 60)} h`;
  }

  private needsCollection(stop: DispatchRouteStop): boolean {
    if (stop.needs_collection != null) return stop.needs_collection;
    return (
      !stop.is_prepaid &&
      !['delivered', 'partial', 'released', 'rejected'].includes(stop.status)
    );
  }

  private amountToCollect(stop: DispatchRouteStop): number {
    return this.needsCollection(stop) ? Number(stop.dispatch_note?.grand_total || 0) : 0;
  }

  private formatAddress(stop: DispatchRouteStop): string {
    const note = stop.dispatch_note;
    const a: DispatchDeliveryAddress | null =
      note?.customer_address ?? note?.order?.shipping_address_snapshot ?? null;
    if (!a) return 'Sin dirección';
    const parts = [a.address_line1 ?? a.line1 ?? a.address, a.city]
      .map((p) => (typeof p === 'string' ? p.trim() : ''))
      .filter((p) => p.length > 0);
    return parts.length ? parts.join(', ') : 'Sin dirección';
  }
}
