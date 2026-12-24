import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, catchError, map, of, throwError } from 'rxjs';
import { shareReplay } from 'rxjs/operators';
import { environment } from '../../../environments/environment';

/**
 * Municipio del catálogo Divipola que la DIAN valida.
 *
 * Trae SIEMPRE su departamento. Ese es el punto: el selector no ofrece
 * municipio y departamento por separado, así que una combinación imposible
 * (Medellín / Cundinamarca) no se puede ni expresar en la UI.
 *
 * Espejo de `DianMunicipalityOption` en
 * `apps/backend/src/domains/store/addresses/dian-municipalities.service.ts`.
 */
export interface DianMunicipalityOption {
  /** Código DANE de 5 dígitos → `addresses.municipality_code`. */
  code: string;
  name: string;
  /** Los 2 primeros dígitos de `code`. */
  department_code: string;
  department_name: string;
  postal_code: string;
}

/** Departamento del catálogo Divipola que publica la DIAN. */
export interface DianDepartmentOption {
  code: string;
  name: string;
}

/** Resultado de una página de búsqueda. */
export interface DianMunicipalitySearchResult {
  items: DianMunicipalityOption[];
  /** Municipios que cumplen el filtro, no solo los de esta página. */
  total: number;
  hasMore: boolean;
}

const EMPTY_RESULT: DianMunicipalitySearchResult = {
  items: [],
  total: 0,
  hasMore: false,
};

/** Primera página ociosa: pocas filas, solo para que el desplegable no abra vacío. */
const FIRST_PAGE_LIMIT = 8;
/** Al teclear vale la pena una ventana más ancha. */
const SEARCH_LIMIT = 20;

/** Envelope estándar de `ResponseService.paginated`. */
interface PaginatedEnvelope<T> {
  data: T[];
  meta?: { total?: number; page?: number; limit?: number };
}

/** Envelope estándar de `ResponseService.success`. */
interface SuccessEnvelope<T> {
  data: T;
}

/**
 * Lectura del catálogo DANE (Divipola) expuesto por
 * `GET /store/addresses/dian/municipalities`.
 *
 * El catálogo son 1122 municipios y vive UNA sola vez en el backend
 * (`dian-geography.ts`); aquí no se replica ni se descarga entero: se busca
 * contra el servidor, igual que `ChartAccountLookupService`. El debounce vive
 * en el componente que consume, no aquí.
 *
 * Los municipios son datos estáticos de gobierno, así que cachear por término
 * de búsqueda para toda la vida de la pestaña es seguro y ahorra la mayoría de
 * las peticiones: varios formularios de dirección abiertos en la misma sesión
 * comparten resultados.
 */
@Injectable({ providedIn: 'root' })
export class DianMunicipalityLookupService {
  private readonly http = inject(HttpClient);
  /**
   * Base del endpoint DANE. Por defecto `/store/addresses/dian/municipalities`
   * (gateado por `store:addresses:read|create`, `store:pos:access` o
   * `store:customers:create`). El super-admin reusa este servicio
   * pero consume el espejo bajo `/superadmin/addresses/dian/municipalities`
   * — el form debe setearlo vía `setBaseUrl` antes de la primera consulta,
   * idealmente en su constructor o `ngOnInit`.
   */
  private customBaseUrl: string | null = null;

  private get effectiveBaseUrl(): string {
    if (this.customBaseUrl) return this.customBaseUrl;
    if (
      typeof window !== 'undefined' &&
      window.location.pathname.startsWith('/super-admin')
    ) {
      return `${environment.apiUrl}/superadmin/addresses/dian/municipalities`;
    }
    return `${environment.apiUrl}/store/addresses/dian/municipalities`;
  }

  /** Cambia la base del endpoint DANE (e.g. super-admin reusa este servicio). */
  setBaseUrl(url: string | null): void {
    this.customBaseUrl = url;
  }

  /** Búsquedas ya resueltas, por `término|límite`. */
  private readonly searches = new Map<
    string,
    Observable<DianMunicipalitySearchResult>
  >();
  /** Municipios ya resueltos por código, para hidratar el CVA sin repetir GET. */
  private readonly byCode = new Map<string, DianMunicipalityOption>();
  /** Catálogos completos ya solicitados, segmentados por base efectiva. */
  private readonly departments = new Map<string, Observable<DianDepartmentOption[]>>();
  private readonly byDepartment = new Map<string, Observable<DianMunicipalityOption[]>>();

  /** Departamentos DANE para poblar el selector de dirección. */
  listDepartments(): Observable<DianDepartmentOption[]> {
    const municipalitiesUrl = this.effectiveBaseUrl;
    const cacheKey = municipalitiesUrl;
    const cached = this.departments.get(cacheKey);
    if (cached) return cached;

    const departmentsUrl = municipalitiesUrl.replace(/\/municipalities\/?$/, '/departments');
    const request$ = this.http
      .get<SuccessEnvelope<DianDepartmentOption[]>>(departmentsUrl)
      .pipe(
        map((res) => Array.isArray(res?.data) ? res.data : []),
        // Un fallo NUNCA queda en caché: se saca la entrada para que
        // «Reintentar» (o el siguiente formulario) vuelva a pedir de verdad.
        catchError((err: unknown) => {
          this.departments.delete(cacheKey);
          return throwError(() => err);
        }),
        shareReplay({ bufferSize: 1, refCount: false }),
      );
    this.departments.set(cacheKey, request$);
    return request$;
  }

  /** Municipios completos de un departamento, sin el límite de búsqueda paginada. */
  listByDepartment(code: string): Observable<DianMunicipalityOption[]> {
    const municipalitiesUrl = this.effectiveBaseUrl;
    const cacheKey = `${municipalitiesUrl}|${code}`;
    const cached = this.byDepartment.get(cacheKey);
    if (cached) return cached;

    const request$ = this.http
      .get<PaginatedEnvelope<DianMunicipalityOption>>(municipalitiesUrl, {
        params: new HttpParams().set('department_code', code),
      })
      .pipe(
        map((res) => {
          const items = Array.isArray(res?.data) ? res.data : [];
          for (const item of items) this.byCode.set(`${municipalitiesUrl}|${item.code}`, item);
          return items;
        }),
        catchError((err: unknown) => {
          this.byDepartment.delete(cacheKey);
          return throwError(() => err);
        }),
        shareReplay({ bufferSize: 1, refCount: false }),
      );
    this.byDepartment.set(cacheKey, request$);
    return request$;
  }

  /**
   * Busca por código DANE, nombre de municipio o nombre de departamento.
   * Sin término devuelve la primera página del catálogo.
   */
  search(term: string): Observable<DianMunicipalitySearchResult> {
    const trimmed = term?.trim() ?? '';
    const limit = trimmed ? SEARCH_LIMIT : FIRST_PAGE_LIMIT;
    const municipalitiesUrl = this.effectiveBaseUrl;
    const key = `${municipalitiesUrl}|${trimmed.toLowerCase()}|${limit}`;

    const cached = this.searches.get(key);
    if (cached) return cached;

    let params = new HttpParams().set('limit', String(limit));
    if (trimmed) params = params.set('search', trimmed);

    const request$ = this.http
      .get<PaginatedEnvelope<DianMunicipalityOption>>(municipalitiesUrl, { params })
      .pipe(
        map((res) => {
          const items = Array.isArray(res?.data) ? res.data : [];
          // Alimenta la caché por código para que una hidratación posterior de
          // un municipio ya visto no vuelva a salir a la red.
          for (const item of items) this.byCode.set(`${municipalitiesUrl}|${item.code}`, item);
          const total = res?.meta?.total ?? items.length;
          return { items, total, hasMore: total > items.length };
        }),
        // El vacío de un error se devuelve, pero no se cachea: si no, esa
        // búsqueda quedaría vacía para siempre en la pestaña.
        catchError(() => {
          this.searches.delete(key);
          return of(EMPTY_RESULT);
        }),
        shareReplay({ bufferSize: 1, refCount: false }),
      );

    this.searches.set(key, request$);
    return request$;
  }

  /**
   * Resuelve un código DANE guardado a su municipio, para que un formulario en
   * modo edición pinte «Medellín (Antioquia)» y no un campo vacío sobre un
   * valor que sí está puesto. Sin esto, un «Guardar» a ciegas lo borraría.
   */
  resolveByCode(
    code: string | null | undefined,
  ): Observable<DianMunicipalityOption | null> {
    const trimmed = code?.trim();
    if (!trimmed) return of(null);

    const municipalitiesUrl = this.effectiveBaseUrl;
    const cacheKey = `${municipalitiesUrl}|${trimmed}`;
    const cached = this.byCode.get(cacheKey);
    if (cached) return of(cached);

    return this.search(trimmed).pipe(
      map((res) => {
        const exact = res.items.find((item) => item.code === trimmed) ?? null;
        if (exact) this.byCode.set(cacheKey, exact);
        return exact;
      }),
    );
  }

  /**
   * Traduce los NOMBRES de un geocodificador a un municipio del catálogo.
   *
   * Nominatim devuelve «Medellín»/«Antioquia» y nunca el código DANE, así que
   * tras ubicar una dirección en el mapa hay que traducir. `null` significa «no
   * se pudo resolver, que lo elija el operador» — jamás se sustituye por Bogotá.
   */
  resolveByName(
    city: string | null | undefined,
    department: string | null | undefined,
  ): Observable<DianMunicipalityOption | null> {
    const cityTrimmed = city?.trim();
    const departmentTrimmed = department?.trim();
    if (!cityTrimmed || !departmentTrimmed) return of(null);

    const params = new HttpParams()
      .set('city', cityTrimmed)
      .set('department', departmentTrimmed);

    const municipalitiesUrl = this.effectiveBaseUrl;
    return this.http
      .get<SuccessEnvelope<DianMunicipalityOption | null>>(
        `${municipalitiesUrl}/resolve`,
        { params },
      )
      .pipe(
        map((res) => {
          const match = res?.data ?? null;
          if (match?.code) this.byCode.set(`${municipalitiesUrl}|${match.code}`, match);
          return match;
        }),
        catchError(() => of(null)),
      );
  }
}
