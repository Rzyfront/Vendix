import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, catchError, map, of, tap } from 'rxjs';
import { shareReplay } from 'rxjs/operators';
import { environment } from '../../../environments/environment';

/**
 * Normalized store user option for selector components.
 *
 * Shape is derived from the real `GET /store/users` payload, where each item is
 * `{ id, email, first_name, last_name, phone, state, ... }` (see
 * `apps/backend/src/domains/store/store-users/store-users.service.ts`).
 * The backend does not expose an avatar URL today, so `avatar_url` is kept
 * optional/nullable for forward compatibility and consumers fall back to an
 * initials/icon avatar.
 */
export interface StoreUserOption {
  id: number;
  name: string;
  avatar_url?: string | null;
  email?: string;
}

/** Raw item shape returned by `GET /store/users`. */
interface RawStoreUser {
  id: number;
  email?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  avatar_url?: string | null;
}

/** Standard paginated envelope: `{ success, message, data, meta }`. */
interface PaginatedEnvelope<T> {
  data: T[];
  meta?: { total?: number; page?: number; limit?: number };
}

/** Options accepted by {@link StoreUserLookupService.search}. */
export interface StoreUserSearchOptions {
  limit?: number;
  /** User ids to drop from the result set (e.g. the already-selected driver). */
  excludeIds?: number[];
  /**
   * Role name to exclude from results (server-side `exclude_role`). Used by
   * staff-only pickers to hide ecommerce customers (who are also store users).
   */
  excludeRole?: string;
  /**
   * Role name the results must carry (server-side `role`). Used by pickers
   * that only accept one role, e.g. the carrier picker of a dispatch route.
   * Ignored in `'staff'` mode (its DTO does not accept it).
   */
  role?: string;
  /**
   * B9 — `'staff'` routes the search to `GET /store/users/staff-lookup`
   * instead of `GET /store/users`. The default endpoint requires
   * `store:users:read` ("solo owner/admin"), which cashier/waiter do not
   * hold; `staff-lookup` is gated by `store:pos:access` (granted to both)
   * and returns only `{id, first_name, last_name}`. Use this mode for any
   * picker reachable by cashier/waiter (e.g. the POS waiter-tip selector).
   */
  mode?: 'default' | 'staff';
}

const DEFAULT_LIMIT = 10;

/**
 * Store-scoped lookup for users (`GET /store/users`).
 *
 * The endpoint is automatically scoped to the active store via
 * `StorePrismaService` + request context on the backend, so no store id is sent
 * from the client. Debounce lives in the consuming component, not here.
 */
@Injectable({ providedIn: 'root' })
export class StoreUserLookupService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiUrl}/store/users`;
  /** B9 — `store:pos:access`-gated staff search (see {@link StoreUserSearchOptions.mode}). */
  private readonly staffLookupUrl = `${environment.apiUrl}/store/users/staff-lookup`;

  /**
   * Resolved users by `mode:id`, shared across every selector instance so a
   * board full of pickers asks for each person once. Misses are evicted, so a
   * user created later still resolves on the next attempt.
   */
  private readonly byIdCache = new Map<string, Observable<StoreUserOption | null>>();

  /**
   * Remote search against `GET /store/users?search=&limit=&state=ACTIVE`, or,
   * with `opts.mode === 'staff'`, `GET /store/users/staff-lookup?search=&limit=`
   * (see {@link StoreUserSearchOptions.mode}). The staff endpoint's DTO is
   * whitelist-validated with only `search`/`limit`/`ids`, so `state`/`exclude_role`/`role`
   * are never sent on that path — they would 400 under `forbidNonWhitelisted`.
   *
   * @param term Free-text search (matches first name / last name / email).
   * @param opts Optional `limit`, `excludeIds`, `excludeRole`, `role`, `mode`.
   */
  search(term: string, opts?: StoreUserSearchOptions): Observable<StoreUserOption[]> {
    const trimmed = term?.trim() ?? '';
    const limit = opts?.limit ?? DEFAULT_LIMIT;
    const excludeIds = opts?.excludeIds ?? [];
    const isStaffMode = opts?.mode === 'staff';

    let params = new HttpParams().set('limit', String(limit));
    if (trimmed) {
      params = params.set('search', trimmed);
    }
    if (!isStaffMode) {
      params = params.set('state', 'ACTIVE');
      if (opts?.excludeRole) {
        params = params.set('exclude_role', opts.excludeRole);
      }
      if (opts?.role) {
        params = params.set('role', opts.role);
      }
    }

    return this.http
      .get<PaginatedEnvelope<RawStoreUser>>(isStaffMode ? this.staffLookupUrl : this.baseUrl, {
        params,
      })
      .pipe(
        map((res) => (res?.data ?? []).map(toStoreUserOption)),
        map((options) =>
          excludeIds.length
            ? options.filter((o) => !excludeIds.includes(o.id))
            : options,
        ),
        catchError(() => of([] as StoreUserOption[])),
      );
  }

  /**
   * QUI-1284 — todo el personal de la tienda, también inactivo, para los filtros
   * por persona de los reportes (`store:analytics:read`). A diferencia de
   * {@link search}, deja pasar el error: una falla no es «no hay nadie».
   */
  reportPeople(): Observable<StoreUserOption[]> {
    return this.http
      .get<PaginatedEnvelope<RawStoreUser>>(`${this.baseUrl}/report-people`)
      .pipe(map((res) => (res?.data ?? []).map(toStoreUserOption)));
  }

  /**
   * Resolve a single user by id so `writeValue(id)`/the `value` input can
   * render a name. Returns `null` when the id is not found.
   *
   * Asks the backend for that exact id (`?ids=<id>`) on the same endpoint the
   * mode searches with. It used to scan only the first page of store users
   * (customers included) in default mode and never call the API in staff
   * mode, so any assignee outside that page — or every assignee in the CRM —
   * rendered as `Usuario #id`.
   */
  getById(id: number, opts?: { mode?: 'default' | 'staff' }): Observable<StoreUserOption | null> {
    if (id == null) {
      return of(null);
    }
    const isStaffMode = opts?.mode === 'staff';
    const key = `${isStaffMode ? 'staff' : 'default'}:${id}`;
    const cached = this.byIdCache.get(key);
    if (cached) {
      return cached;
    }

    const params = new HttpParams().set('ids', String(id)).set('limit', '1');
    const request$ = this.http
      .get<PaginatedEnvelope<RawStoreUser>>(isStaffMode ? this.staffLookupUrl : this.baseUrl, {
        params,
      })
      .pipe(
        map((res) => {
          const raw = (res?.data ?? []).find((u) => u.id === id);
          return raw ? toStoreUserOption(raw) : null;
        }),
        catchError(() => of(null)),
        tap((user) => {
          if (!user) this.byIdCache.delete(key);
        }),
        shareReplay({ bufferSize: 1, refCount: false }),
      );
    this.byIdCache.set(key, request$);
    return request$;
  }
}

/** Maps a raw `/store/users` item into a normalized {@link StoreUserOption}. */
function toStoreUserOption(raw: RawStoreUser): StoreUserOption {
  const name =
    [raw.first_name, raw.last_name].filter(Boolean).join(' ').trim() ||
    raw.email ||
    `Usuario #${raw.id}`;
  return {
    id: raw.id,
    name,
    avatar_url: raw.avatar_url ?? null,
    email: raw.email ?? undefined,
  };
}
