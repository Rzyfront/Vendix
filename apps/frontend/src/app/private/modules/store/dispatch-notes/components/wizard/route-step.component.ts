import {
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable, Subject, catchError, forkJoin, map, of, switchMap } from 'rxjs';

import {
  IconComponent,
  InputComponent,
  InputsearchComponent,
  StoreUserSelectComponent,
  TextareaComponent,
} from '../../../../../../shared/components';
import { formatDateOnlyUTC } from '../../../../../../shared/utils/date.util';

import { WizardStepSectionComponent } from './wizard-step-section.component';
import { PlanillasRutasService } from '../../../planillas-rutas/services/planillas-rutas.service';
import {
  DispatchRoute,
  DispatchRouteStatus,
  PaginatedDispatchRoutesResponse,
} from '../../../planillas-rutas/interfaces/planilla.interface';
import { CreateDispatchFromOrderNewRouteDto } from '../../interfaces/dispatch-note.interface';
import { DispatchNoteWizardService, WizardRouteMode } from '../../services/dispatch-note-wizard.service';

/** Statuses the backend always accepts when appending a remisión to an existing route. */
export const ASSIGNABLE_ROUTE_STATUSES: ReadonlyArray<DispatchRouteStatus> = ['draft', 'dispatched'];

/** Statuses requested for the main ("assignable first") block. in_transit is only assignable on carrier routes. */
export const OPEN_ROUTE_STATUSES: DispatchRouteStatus[] = ['draft', 'dispatched', 'in_transit'];

/** Statuses that never admit new remisiones (secondary block). */
export const FINISHED_ROUTE_STATUSES: DispatchRouteStatus[] = ['closed', 'voided'];

export const ROUTES_PAGE_SIZE = 20;
export const FINISHED_ROUTES_PREVIEW = 5;

export const OPEN_ROUTE_NOT_ASSIGNABLE_REASON =
  'No admite nuevas remisiones: solo se asignan rutas en Borrador o Despachada (o En ruta si es de Repartos).';
export const FINISHED_ROUTE_REASON = 'Ruta cerrada o anulada';

/**
 * Mirrors the backend rule (dispatch-notes.service `appendToRoute`): draft and
 * dispatched always; in_transit only when the route is a carrier (Repartos) route.
 */
export function isRouteAssignable(
  route: Pick<DispatchRoute, 'status'> & Partial<Pick<DispatchRoute, 'is_carrier_route'>>,
): boolean {
  if (ASSIGNABLE_ROUTE_STATUSES.includes(route.status)) return true;
  return route.status === 'in_transit' && route.is_carrier_route === true;
}

/** Human label of a route: `PLN2610280001 · dividivi`. */
export function routeDisplayLabel(route: Pick<DispatchRoute, 'route_number' | 'route_code'>): string {
  return route.route_code ? `${route.route_number} · ${route.route_code}` : route.route_number;
}

export const ROUTE_STATUS_LABELS: Record<DispatchRouteStatus, string> = {
  draft: 'Borrador',
  dispatched: 'Despachada',
  in_transit: 'En ruta',
  closed: 'Cerrada',
  voided: 'Anulada',
};

interface RoutesRequest {
  query: string;
  page: number;
}

interface RoutesResult {
  request: RoutesRequest;
  /** null when the assignable request failed. */
  open: PaginatedDispatchRoutesResponse | null;
  /** undefined on "Ver más" pages (block untouched); null when it failed. */
  finished?: PaginatedDispatchRoutesResponse | null;
}

/**
 * Route step (ref 2026-06-25).
 *
 * Optional. The operator picks one of three modes:
 *   - none     : free-standing remisión (default).
 *   - existing : append this remisión as a stop on an existing route. Open
 *                routes (draft/dispatched/in_transit) are listed first with
 *                "Ver más" pagination; closed/voided ones are shown apart,
 *                disabled. Searches run through a switchMap so a stale
 *                response never overwrites the current one.
 *   - new      : create a new planilla inline. The planilla is created
 *                atomically with the remisión via
 *                `CreateFromOrderDto.route_assignment.new_route`.
 *
 * The component owns the local form state for the "new" sub-form and
 * mirrors the result into the wizard service as a `NewRouteDto` on every
 * change so `canProceed` (step 3) can validate the draft.
 */
@Component({
  selector: 'app-dispatch-wizard-route-step',
  standalone: true,
  imports: [
    FormsModule,
    NgTemplateOutlet,
    IconComponent,
    InputComponent,
    InputsearchComponent,
    StoreUserSelectComponent,
    TextareaComponent,
    WizardStepSectionComponent,
  ],
  template: `
    <app-wizard-step-section
      icon="truck"
      title="Ruta"
      subtitle="Asigna una ruta ahora o deja la remisión sin ruta (se creará como borrador)"
      [dense]="true"
    >
      <!-- Mode radio group -->
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
        @for (opt of modeOptions; track opt.value) {
          <button
            type="button"
            class="p-2.5 border-2 rounded-lg text-left transition-colors"
            [class]="
              wizardService.routeMode() === opt.value
                ? 'border-[var(--color-primary)] bg-[var(--color-primary-light)]'
                : 'border-[var(--color-border)] hover:border-[var(--color-primary)]/40'
            "
            (click)="onModeChange(opt.value)"
          >
            <div class="flex items-center gap-1.5">
              <app-icon [name]="opt.icon" [size]="16"></app-icon>
              <span class="text-sm font-medium">{{ opt.label }}</span>
            </div>
            <p class="text-xs text-[var(--color-text-muted)] mt-0.5">
              {{ opt.description }}
            </p>
          </button>
        }
      </div>

      <!-- existing -->
      @if (wizardService.routeMode() === 'existing') {
        <div class="space-y-1.5">
          <app-inputsearch
            placeholder="Buscar ruta por # o nombre..."
            [debounceTime]="300"
            [ngModel]="searchQuery()"
            (search)="onRouteSearch($event)"
          ></app-inputsearch>

          @if (loadingRoutes()) {
            <p class="text-xs text-[var(--color-text-secondary)] py-1.5 px-1">
              Buscando rutas...
            </p>
          }

          @if (emptyMessage(); as msg) {
            <p class="text-xs text-[var(--color-text-muted)] py-2 px-1">{{ msg }}</p>
          }

          @if (!loadingRoutes()) {
            @for (r of routes(); track r.id) {
              <ng-container
                *ngTemplateOutlet="routeCard; context: { $implicit: r }"
              ></ng-container>
            }

            @if (hasMore()) {
              <button
                type="button"
                class="w-full text-xs font-medium text-[var(--color-primary)] py-1.5 rounded-lg hover:bg-[var(--color-primary-light)] transition-colors disabled:opacity-60"
                [disabled]="loadingMore()"
                (click)="onLoadMore()"
              >
                {{ loadingMore() ? 'Cargando más rutas...' : 'Ver más rutas' }}
              </button>
            }

            @if (finishedRoutes().length > 0) {
              <p class="text-xs font-medium uppercase tracking-wider text-[var(--color-text-muted)] pt-2 px-1">
                No admiten remisiones
              </p>
              @for (r of finishedRoutes(); track r.id) {
                <ng-container
                  *ngTemplateOutlet="routeCard; context: { $implicit: r }"
                ></ng-container>
              }
              @if (finishedRemaining() > 0) {
                <p class="text-xs text-[var(--color-text-muted)] px-1">
                  y {{ finishedRemaining() }} más cerradas o anuladas
                </p>
              }
            }
          }
        </div>

        <ng-template #routeCard let-r>
          <button
            type="button"
            class="w-full text-left p-2 border rounded-lg transition-colors"
            [disabled]="!isAssignable(r)"
            [class]="
              !isAssignable(r)
                ? 'border-[var(--color-border)] opacity-60 cursor-not-allowed'
                : wizardService.selectedRouteId() === r.id
                  ? 'border-[var(--color-primary)] bg-[var(--color-primary-light)]'
                  : 'border-[var(--color-border)] hover:border-[var(--color-primary)]/40'
            "
            (click)="onPickRoute(r)"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="text-sm truncate">
                <span class="font-semibold">{{ r.route_number }}</span>
                @if (r.route_code) {
                  <span class="text-[var(--color-text-secondary)]"> · {{ r.route_code }}</span>
                }
              </span>
              <span class="text-xs uppercase tracking-wider text-[var(--color-text-muted)] shrink-0">
                {{ statusLabels[r.status] }}
              </span>
            </div>
            @if (routeMeta(r); as meta) {
              <p class="text-xs text-[var(--color-text-muted)] mt-0.5">{{ meta }}</p>
            }
            @if (!isAssignable(r)) {
              <p class="text-xs text-[var(--color-text-muted)] mt-0.5">
                {{ unassignableReason(r) }}
              </p>
            }
          </button>
        </ng-template>
      }

      <!-- new -->
      @if (wizardService.routeMode() === 'new') {
        <div class="space-y-2 border-t border-[var(--color-border)] pt-2.5">
          <app-store-user-select
            placeholder="Buscar conductor..."
            [ngModel]="driverUserId()"
            (ngModelChange)="setDriver($event)"
          ></app-store-user-select>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <app-input
              type="date"
              label="Fecha planeada"
              [ngModel]="plannedDate()"
              (ngModelChange)="setPlannedDate($event)"
            ></app-input>

            <app-input
              type="text"
              label="Código (opcional)"
              placeholder="Ej. R-001"
              [ngModel]="routeCode()"
              (ngModelChange)="setRouteCode($event)"
            ></app-input>
          </div>

          <app-textarea
            label="Notas (opcional)"
            placeholder="Notas internas de la ruta..."
            [rows]="2"
            [ngModel]="notes()"
            (ngModelChange)="setNotes($event)"
          ></app-textarea>
        </div>
      }
    </app-wizard-step-section>
  `,
})
export class RouteStepComponent {
  readonly wizardService = inject(DispatchNoteWizardService);
  private readonly planillasService = inject(PlanillasRutasService);
  private readonly destroyRef = inject(DestroyRef);

  readonly modeOptions: Array<{
    value: WizardRouteMode;
    label: string;
    description: string;
    icon: string;
  }> = [
    { value: 'none', label: 'Sin ruta', description: 'Entrega directa desde la remisión.', icon: 'x' },
    { value: 'existing', label: 'Ruta existente', description: 'Asignar a una ruta abierta (borrador o despachada).', icon: 'truck' },
    { value: 'new', label: 'Nueva ruta', description: 'Crear ruta y asignar la remisión.', icon: 'plus-circle' },
  ];

  readonly statusLabels = ROUTE_STATUS_LABELS;

  /** Last search text sent (trimmed); reused by "Ver más" and mode re-entry. */
  readonly searchQuery = signal('');
  /** True while the current page-1 request is pending. */
  readonly loadingRoutes = signal(false);
  /** True while the current "Ver más" request is pending (list stays visible). */
  readonly loadingMore = signal(false);
  /** Open routes (draft/dispatched/in_transit), accumulated across pages. */
  readonly routes = signal<DispatchRoute[]>([]);
  /** Preview of closed/voided routes (page 1 only). */
  readonly finishedRoutes = signal<DispatchRoute[]>([]);
  readonly finishedTotal = signal(0);
  readonly page = signal(1);
  readonly totalPages = signal(1);

  readonly hasMore = computed(() => this.page() < this.totalPages());
  readonly finishedRemaining = computed(() =>
    Math.max(0, this.finishedTotal() - this.finishedRoutes().length),
  );
  /** Empty-state text, or null when there is something to show / still loading. */
  readonly emptyMessage = computed<string | null>(() => {
    if (this.loadingRoutes() || this.routes().length > 0) return null;
    if (this.finishedRoutes().length > 0) {
      return 'No hay rutas en Borrador, Despachada o En ruta.';
    }
    const q = this.searchQuery();
    return q ? `No hay rutas que coincidan con "${q}".` : 'No hay rutas registradas.';
  });

  private readonly routesRequest$ = new Subject<RoutesRequest>();

  // New-route draft (mirrors the wizard service).
  readonly driverUserId = signal<number | null>(null);
  readonly plannedDate = signal<string>('');
  readonly routeCode = signal<string>('');
  readonly notes = signal<string>('');

  constructor() {
    this.routesRequest$
      .pipe(
        switchMap((req) => this.loadRoutes(req)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((result) => this.applyRoutes(result));

    // Seed the local draft from the service (in case the operator navigates
    // back and forth between steps).
    const existing = this.wizardService.newRouteDraft();
    if (existing) {
      this.driverUserId.set(existing.driver_user_id);
      this.plannedDate.set(existing.planned_date);
      this.routeCode.set(existing.route_code ?? '');
      this.notes.set(existing.notes ?? '');
    }
    if (this.wizardService.routeMode() === 'existing') {
      this.requestRoutes(this.searchQuery(), 1);
    }
  }

  onModeChange(mode: WizardRouteMode): void {
    this.wizardService.setRouteMode(mode);
    if (mode === 'existing') {
      this.requestRoutes(this.searchQuery(), 1);
    }
  }

  onRouteSearch(query: string): void {
    this.requestRoutes(query, 1);
  }

  onLoadMore(): void {
    if (!this.hasMore() || this.loadingMore() || this.loadingRoutes()) return;
    this.requestRoutes(this.searchQuery(), this.page() + 1);
  }

  isAssignable(route: DispatchRoute): boolean {
    return isRouteAssignable(route);
  }

  unassignableReason(route: DispatchRoute): string {
    return FINISHED_ROUTE_STATUSES.includes(route.status)
      ? FINISHED_ROUTE_REASON
      : OPEN_ROUTE_NOT_ASSIGNABLE_REASON;
  }

  /** Secondary line: planned date (date-only, UTC-safe) · driver · plate. */
  routeMeta(route: DispatchRoute): string {
    const parts: string[] = [];
    if (route.planned_date) parts.push(formatDateOnlyUTC(route.planned_date));
    const driver = [route.driver_user?.first_name, route.driver_user?.last_name]
      .filter(Boolean)
      .join(' ');
    if (driver) parts.push(driver);
    if (route.vehicle?.plate) parts.push(route.vehicle.plate);
    return parts.join(' · ');
  }

  onPickRoute(route: DispatchRoute): void {
    if (!this.isAssignable(route)) return;
    this.wizardService.setSelectedRouteId(route.id, routeDisplayLabel(route));
  }

  setDriver(id: number | null): void {
    this.driverUserId.set(id);
    this._pushDraft();
  }
  setPlannedDate(v: string): void {
    this.plannedDate.set(v);
    this._pushDraft();
  }
  setRouteCode(v: string): void {
    this.routeCode.set(v);
    this._pushDraft();
  }
  setNotes(v: string): void {
    this.notes.set(v);
    this._pushDraft();
  }

  private _pushDraft(): void {
    const driver = this.driverUserId();
    const date = this.plannedDate();
    if (!driver || !date) {
      this.wizardService.setNewRouteDraft(null);
      return;
    }
    const draft: CreateDispatchFromOrderNewRouteDto = {
      driver_user_id: driver,
      planned_date: date,
    };
    if (this.routeCode()) draft.route_code = this.routeCode();
    if (this.notes()) draft.notes = this.notes();
    this.wizardService.setNewRouteDraft(draft);
  }

  private requestRoutes(rawQuery: string, page: number): void {
    const query = rawQuery?.trim() ?? '';
    if (page === 1) {
      this.searchQuery.set(query);
      this.loadingRoutes.set(true);
      this.loadingMore.set(false);
    } else {
      this.loadingMore.set(true);
    }
    this.routesRequest$.next({ query, page });
  }

  /**
   * Inner observable of the switchMap: page 1 loads both blocks in parallel,
   * "Ver más" only the open block. Errors are caught here so the outer stream
   * stays alive for the next search.
   */
  private loadRoutes(request: RoutesRequest): Observable<RoutesResult> {
    const search = request.query || undefined;
    const open$ = this.planillasService
      .list({ search, status: OPEN_ROUTE_STATUSES, limit: ROUTES_PAGE_SIZE, page: request.page })
      .pipe(catchError(() => of(null)));

    if (request.page > 1) {
      return open$.pipe(map((open) => ({ request, open })));
    }

    const finished$ = this.planillasService
      .list({ search, status: FINISHED_ROUTE_STATUSES, limit: FINISHED_ROUTES_PREVIEW, page: 1 })
      .pipe(catchError(() => of(null)));

    return forkJoin({ open: open$, finished: finished$ }).pipe(
      map(({ open, finished }) => ({ request, open, finished })),
    );
  }

  private applyRoutes({ request, open, finished }: RoutesResult): void {
    const openData = open?.data ?? [];
    if (request.page === 1) {
      this.routes.set(openData);
      this.page.set(1);
      this.totalPages.set(open?.pagination?.totalPages ?? 1);
      this.finishedRoutes.set(finished?.data ?? []);
      this.finishedTotal.set(finished?.pagination?.total ?? finished?.data?.length ?? 0);
    } else if (open) {
      this.routes.update((list) => [...list, ...openData]);
      this.page.set(request.page);
      this.totalPages.set(open.pagination?.totalPages ?? request.page);
    }
    this.loadingRoutes.set(false);
    this.loadingMore.set(false);
  }
}
