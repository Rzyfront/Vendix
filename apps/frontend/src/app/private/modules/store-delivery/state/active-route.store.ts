import { Injectable, computed, inject, signal, DestroyRef } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  RepartosApiError,
  RepartosService,
} from '../services/repartos.service';
import type {
  CarrierActiveRouteResponse,
  CarrierPayout,
  DispatchRoute,
  DispatchRouteStop,
} from '../interfaces/repartos.interface';
import { isUnclassifiedDataError } from '../../../../core/utils/parse-api-error';

/**
 * Estado global (singleton) de la ruta activa del carrier en Vendix Repartos.
 *
 * Es la única fuente de verdad de "mi ruta" para toda la cáscara `/repartos`:
 * el shell dispara `resolve()` al montar, el bottom-nav lee `activeRouteId` y
 * `pendingStopsCount` para el badge, y las páginas F3-F6 (pool/ruta/mapa/sesión)
 * mutan el estado tras cada acción (claim, dispatch, start/settle/release, close)
 * vía `set()` / `refresh()`.
 *
 * Zoneless-safe: todo el estado observado por plantillas vive en signals; los
 * derivados son `computed`. La suscripción HTTP se ata a `takeUntilDestroyed`
 * con el `DestroyRef` del root injector (vive lo que vive la app).
 *
 * QUI-660 — planillas asignadas por la tienda: `selectedRouteId` elige sobre
 * qué ruta opera la app (null = mi ruta del pool, comportamiento histórico).
 * `assignedRoutes` lista las planillas activas del panel asignadas a mí
 * (`GET routes?active=true`, `is_carrier_route=false`). Si no tengo ruta del
 * pool y sí asignadas, se autoselecciona la primera.
 */
@Injectable({ providedIn: 'root' })
export class ActiveRouteStore {
  private readonly repartosService = inject(RepartosService);
  private readonly destroyRef = inject(DestroyRef);

  /** Ruta activa (draft/dispatched/in_transit) o `null` si no hay ninguna. */
  readonly activeRoute = signal<DispatchRoute | null>(null);
  /** Paradas de la ruta activa. */
  readonly stops = signal<DispatchRouteStop[]>([]);
  /** Payout estimado/ganado del carrier por la ruta. */
  readonly payout = signal<CarrierPayout | null>(null);
  /** Cargando la ruta activa (primera resolución o refresh). */
  readonly loading = signal(false);
  /**
   * QUI-660 r3 — mensaje del último fallo al cargar la ruta (red, 5xx…). La
   * selección se conserva; la página ofrece «Reintentar». Tras un cambio de
   * ruta (r4) el estado está vacío: nunca quedan datos de otra ruta.
   * `null` tras una carga correcta.
   */
  readonly loadError = signal<string | null>(null);
  /**
   * QUI-660 r3 — mensaje del último fallo al listar las planillas asignadas.
   * La lista previa se conserva. `null` tras una carga correcta.
   */
  readonly assignedError = signal<string | null>(null);

  /**
   * Ruta seleccionada: `null` = mi ruta del pool; un id = planilla asignada.
   * Todas las operaciones de ruta de las páginas lo pasan al servicio.
   */
  readonly selectedRouteId = signal<number | null>(null);
  /** Planillas activas del panel asignadas a mí (QUI-660). */
  readonly assignedRoutes = signal<DispatchRoute[]>([]);
  /**
   * Si tengo ruta propia del pool (se conoce al cargar sin `selectedRouteId`).
   * Decide si el selector ofrece la opción «Mi ruta del pool».
   */
  readonly hasPoolRoute = signal(false);
  /** True cuando la ruta seleccionada es una planilla asignada por la tienda. */
  readonly isAssignedSelected = computed(() => this.selectedRouteId() !== null);
  /**
   * Si la ruta seleccionada admite reordenar paradas («Aplicar orden óptimo»).
   * Mismo gate que el backend (no cambia): la ruta del pool se reordena en
   * cualquier estado activo; una planilla asignada (`is_carrier_route=false`)
   * solo en `draft`/`dispatched` — en `in_transit` el motor responde 409.
   */
  readonly canReorderStops = computed<boolean>(() => {
    const route = this.activeRoute();
    if (!route) return false;
    const assigned = route.is_carrier_route === false || this.isAssignedSelected();
    if (!assigned) return true;
    return route.status === 'draft' || route.status === 'dispatched';
  });

  /**
   * QUI-660 r4 — la ruta en pantalla es la seleccionada: hay ruta cargada y,
   * con una planilla asignada elegida, su id coincide. Las acciones de la página
   * (iniciar, liquidar, liberar, cerrar) no llaman al API si es `false`, para no
   * mandar `route_id = X` sobre datos de otra ruta.
   */
  readonly selectedRouteReady = computed<boolean>(() => {
    const route = this.activeRoute();
    if (!route) return false;
    const selected = this.selectedRouteId();
    return selected === null || route.id === selected;
  });

  /** True una vez que la primera resolución terminó (con o sin ruta). */
  private readonly resolved = signal(false);

  /** Id de la ruta activa, o `null`. Consumido por el bottom-nav. */
  readonly activeRouteId = computed<number | null>(
    () => this.activeRoute()?.id ?? null,
  );

  /**
   * Paradas aún por atender (pending / in_progress). Alimenta el badge de
   * "Mi Ruta" en el bottom-nav. Las entregadas/rechazadas/liberadas no cuentan.
   */
  readonly pendingStopsCount = computed<number>(
    () =>
      this.stops().filter(
        (s) => s.status === 'pending' || s.status === 'in_progress',
      ).length,
  );

  /**
   * Resolución perezosa: carga la ruta activa la PRIMERA vez que se invoca
   * (idempotente — múltiples montajes del shell no re-piden). Usa `refresh()`
   * para forzar una recarga tras una mutación.
   */
  resolve(): void {
    if (this.resolved() || this.loading()) return;
    this.load();
    this.refreshAssigned();
  }

  /**
   * Elegir sobre qué ruta opera la app: `null` = mi ruta del pool, un id =
   * planilla asignada. Recarga la ruta.
   */
  select(routeId: number | null): void {
    if (this.selectedRouteId() === routeId) return;
    this.switchTo(routeId);
  }

  /**
   * Volver a mi ruta del pool y recargarla aunque ya estuviera seleccionada
   * (p. ej. tras tomar un pedido: la parada va SIEMPRE a la ruta del pool).
   */
  selectPoolRoute(): void {
    if (this.selectedRouteId() !== null) {
      this.switchTo(null);
      return;
    }
    this.load();
  }

  /**
   * QUI-660 r4 — cambia de ruta: limpia la ruta, paradas, payout y error de la
   * ruta anterior ANTES de cargar, para que nunca se pinte una ruta distinta de
   * la seleccionada (si la carga falla, queda el estado vacío + «Reintentar»).
   * La lista `assignedRoutes` no se toca.
   */
  private switchTo(routeId: number | null): void {
    this.selectedRouteId.set(routeId);
    this.activeRoute.set(null);
    this.stops.set([]);
    this.payout.set(null);
    this.loadError.set(null);
    this.load();
  }

  /**
   * Recarga la lista de planillas asignadas (aviso SSE `route_assigned` /
   * `route_unassigned` o tras cerrar una). Si la seleccionada ya no está
   * (desasignada o cerrada), vuelve a la ruta del pool.
   *
   * `keepSelection`: solo actualiza la lista (chips) sin cambiar la ruta
   * mostrada — tras cerrar una planilla la página sigue con su resumen de
   * cierre en vez de saltar a la ruta del pool.
   */
  refreshAssigned(options: { keepSelection?: boolean } = {}): void {
    this.repartosService
      .getRouteHistory({ page: 1, limit: 50, active: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const assigned = (res.data ?? []).filter((r) => !r.is_carrier_route);
          this.assignedRoutes.set(assigned);
          this.assignedError.set(null);
          if (options.keepSelection) return;
          const selected = this.selectedRouteId();
          if (selected !== null && !assigned.some((r) => r.id === selected)) {
            this.switchTo(null);
            return;
          }
          this.autoSelectAssigned();
        },
        error: (err: unknown) => {
          // r3 (P3-7 de r1): se conserva la lista previa (no se borran los
          // chips por un fallo de red) y se expone el error.
          this.assignedError.set(errorMessage(err, 'No se pudieron cargar tus planillas.'));
        },
      });
  }

  /** Fuerza una recarga de la ruta activa desde el backend. */
  refresh(): void {
    this.load();
  }

  /**
   * QUI-660 r3 — «Reintentar» tras un fallo de carga: recarga la ruta
   * seleccionada y, si también falló, la lista de planillas asignadas.
   */
  retry(): void {
    this.load();
    if (this.assignedError()) this.refreshAssigned({ keepSelection: true });
  }

  private load(): void {
    this.loading.set(true);
    const routeId = this.selectedRouteId();
    this.repartosService
      .getMyActiveRoute(routeId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          // Respuesta tardía de una selección anterior: se descarta.
          if (routeId !== this.selectedRouteId()) return;
          if (routeId === null) this.hasPoolRoute.set(!!res.route);
          this.applyResponse(res);
          this.loadError.set(null);
          this.loading.set(false);
          this.resolved.set(true);
          this.autoSelectAssigned();
        },
        error: (err: unknown) => {
          if (routeId !== this.selectedRouteId()) return;
          // El shell no debe romperse por un fallo de red: se marca resuelto
          // y se deja el estado (vacío si se acababa de cambiar de ruta).
          this.loading.set(false);
          this.resolved.set(true);
          // QUI-660 r3: solo un 404 CARRIER_NO_ACTIVE_ROUTE significa que la
          // planilla asignada ya no es operable (cerrada/anulada/desasignada)
          // → volver a la ruta del pool. Cualquier otro fallo (red, 5xx)
          // conserva la selección: sus acciones no deben ir en silencio contra
          // la ruta del pool. Se expone el error para «Reintentar».
          if (routeId !== null && isNoActiveRouteError(err)) {
            this.switchTo(null);
            return;
          }
          this.loadError.set(errorMessage(err, 'No se pudo cargar tu ruta.'));
        },
      });
  }

  /**
   * Sin ruta del pool resuelta y con planillas asignadas → seleccionar la
   * primera. Solo actúa con la ruta del pool seleccionada y ya resuelta.
   */
  private autoSelectAssigned(): void {
    if (this.selectedRouteId() !== null) return;
    if (!this.resolved() || this.loading()) return;
    if (this.activeRoute()) return;
    const first = this.assignedRoutes()[0];
    if (first) this.select(first.id);
  }

  /**
   * Reemplaza el estado con la respuesta de "mi ruta activa" (usado tras
   * claim/dispatch/settle/release, que ya devuelven la ruta fresca desde F3-F6).
   */
  set(response: CarrierActiveRouteResponse): void {
    this.applyResponse(response);
    this.resolved.set(true);
  }

  private applyResponse(res: CarrierActiveRouteResponse): void {
    this.activeRoute.set(res.route);
    this.stops.set(res.stops ?? []);
    this.payout.set(res.payout ?? null);
  }

  /** Limpia el estado (p. ej. al cerrar la ruta o cerrar sesión). */
  clear(): void {
    this.activeRoute.set(null);
    this.stops.set([]);
    this.payout.set(null);
    this.loading.set(false);
    this.loadError.set(null);
    this.assignedError.set(null);
    this.resolved.set(false);
    this.selectedRouteId.set(null);
    this.assignedRoutes.set([]);
    this.hasPoolRoute.set(false);
  }
}

/**
 * QUI-660 r3 — la planilla pedida ya no es mía o no está activa. El servicio
 * normaliza los errores a `RepartosApiError` (`errorCode`); por si llega crudo,
 * también se acepta un `HttpErrorResponse` 404.
 */
function isNoActiveRouteError(err: unknown): boolean {
  const e = err as Partial<RepartosApiError> & { status?: number } | null;
  if (!e) return false;
  if (e.errorCode === 'CARRIER_NO_ACTIVE_ROUTE') return true;
  const original = e.original as { status?: number } | undefined;
  // P1-1: un 404 de la red de seguridad de datos no significa «sin planilla».
  if (isUnclassifiedDataError(err)) return false;
  return e.status === 404 || original?.status === 404;
}

/** Mensaje para la UI: el `userMessage` normalizado o un texto por defecto. */
function errorMessage(err: unknown, fallback: string): string {
  const message = (err as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message.trim() ? message : fallback;
}
