import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import {
  EMPTY,
  Observable,
  catchError,
  concatMap,
  delay,
  filter,
  firstValueFrom,
  from,
  map,
  merge,
  of,
  shareReplay,
  takeWhile,
  tap,
  timer,
} from 'rxjs';

import { environment } from '../../../../../environments/environment';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import type {
  LoyaltyCounterCard,
  LoyaltyCounterStatus,
  LoyaltyNewCard,
  LoyaltyPreview,
  LoyaltyPreviewRequest,
  LoyaltySaleResult,
  NewLoyaltyCardInput,
  PreparedLoyaltyReward,
} from './loyalty-counter.model';

const CLOSED: LoyaltyCounterStatus = { open: false, requires_card: false, offer: null };
const STATUS_MS = 60_000;
const PREVIEW_MS = 3_000;
const SALE_MS = 10_000;
const FIRST_ANSWER_MS = 1_000;
const TICKET_WAIT_MS = 300;
/** El sello se calcula aparte del cobro: se vuelve a preguntar cada vez más despacio. */
const RESULT_WAITS_MS = [0, 100, 150, 500, 1_000, 2_000, 4_000];

/** QUI-1492 — la tarjeta de fidelidad en la caja y en la mesa. */
@Injectable({ providedIn: 'root' })
export class LoyaltyCounterService {
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthFacade);
  private readonly api = `${environment.apiUrl}/store/loyalty`;

  private readonly state = signal<LoyaltyCounterStatus>(CLOSED);
  private readonly canRead = computed(() => this.has('store:loyalty:read'));

  /** Mientras no se sepa que está encendida, las pantallas de venta quedan como siempre. */
  readonly open = computed(() => this.state().open && this.canRead());
  readonly offer = computed(() => this.state().offer);
  readonly requiresCard = computed(() => this.state().requires_card);
  readonly canEnroll = computed(() => this.has('store:loyalty:enroll'));
  /** Escanear y dar tarjetas: escanear también registra en esta tienda al cliente de otra sede. */
  readonly canScan = computed(() => this.open() && this.canEnroll());
  readonly canRedeem = computed(() => this.has('store:loyalty:redeem'));
  /** Cambia cuando una tarjeta se da o se confirma: hay que releer el avance. */
  readonly changes = signal(0);

  private loaded: { store_id: unknown; at: number } | null = null;
  private lastPreview: { key: string; at: number; result$: Observable<LoyaltyPreview | null> } | null = null;
  private lastSale: { order_id: number; at: number; result$: Observable<LoyaltySaleResult> } | null = null;
  /** El código que mostró cada cliente, por si la tienda lo exige para el premio. */
  private readonly shown = new Map<number, string>();

  /** Se llama al entrar a una pantalla de venta. Sin permiso no pregunta nada. */
  load(force = false): void {
    if (!this.canRead()) return;
    const store_id = this.auth.userStore()?.id;
    const same_store = this.loaded?.store_id === store_id;
    if (!force && same_store && Date.now() - this.loaded!.at < STATUS_MS) return;
    if (!same_store) {
      this.state.set(CLOSED);
      this.shown.clear();
      this.lastPreview = null;
    }
    this.loaded = { store_id, at: Date.now() };
    this.http.get<{ data: LoyaltyCounterStatus }>(`${this.api}/counter`).subscribe({
      next: ({ data }) => {
        if (this.loaded?.store_id === store_id) this.state.set(data ?? CLOSED);
      },
      // Sin respuesta la venta sigue como siempre; se vuelve a preguntar al volver a entrar.
      error: () => (this.loaded = null),
    });
  }

  scan(code: string): Observable<LoyaltyCounterCard> {
    return this.post<LoyaltyCounterCard>('scan', { code });
  }

  enroll(input: NewLoyaltyCardInput): Observable<LoyaltyNewCard> {
    return this.post<LoyaltyNewCard>('cards', input).pipe(tap(() => this.touch()));
  }

  confirm(card_id: string, customer_id?: number): Observable<{ customer_id: number }> {
    return this.post<{ customer_id: number }>(`cards/${card_id}/confirm`, { customer_id }).pipe(
      tap(() => this.touch()),
    );
  }

  remember(customer_id: number, code: string): void {
    this.shown.set(customer_id, code);
  }

  /** Terminó su venta: para usar otro premio vuelve a mostrar la tarjeta. */
  forget(customer_id: number): void {
    this.shown.delete(customer_id);
  }

  prepare(reward_id: number, customer_id: number): Observable<PreparedLoyaltyReward> {
    return this.post<PreparedLoyaltyReward>(`rewards/${reward_id}/prepare`, {
      store_id: this.auth.userStore()?.id,
      card_code: this.shown.get(customer_id),
    });
  }

  /** `null` si no se pudo calcular. La caja lo muestra en dos sitios: preguntan una sola vez. */
  preview(request: LoyaltyPreviewRequest): Observable<LoyaltyPreview | null> {
    const key = JSON.stringify([request, this.changes()]);
    const last = this.lastPreview;
    if (last?.key === key && Date.now() - last.at < PREVIEW_MS) return last.result$;
    const result$ = this.post<LoyaltyPreview>('preview', request).pipe(
      catchError(() => of(null)),
      shareReplay(1),
    );
    this.lastPreview = { key, at: Date.now(), result$ };
    return result$;
  }

  /** Lo que dejó una venta cobrada, hasta que quede calculado. La pantalla y el tiquete preguntan una vez. */
  saleResult(order_id: number): Observable<LoyaltySaleResult> {
    const last = this.lastSale;
    if (last?.order_id === order_id && Date.now() - last.at < SALE_MS) return last.result$;
    const result$ = this.pollSale(order_id).pipe(shareReplay(1));
    this.lastSale = { order_id, at: Date.now(), result$ };
    return result$;
  }

  /** Espera un momento a que el tiquete alcance a llevar los sellos; nunca frena la impresión. */
  async saleReady(order_id: number): Promise<void> {
    const first = await firstValueFrom(
      merge(this.saleResult(order_id), timer(FIRST_ANSWER_MS).pipe(map(() => null))),
      { defaultValue: null },
    );
    if (!first?.has_card || first.status === 'done') return;
    await firstValueFrom(
      merge(
        this.saleResult(order_id).pipe(filter((result) => result.status === 'done')),
        timer(TICKET_WAIT_MS),
      ),
      { defaultValue: null },
    );
  }

  private pollSale(order_id: number): Observable<LoyaltySaleResult> {
    return from(RESULT_WAITS_MS).pipe(
      concatMap((wait) => of(null).pipe(delay(wait))),
      concatMap(() => this.http.get<{ data: LoyaltySaleResult }>(`${this.api}/orders/${order_id}`)),
      map(({ data }) => data),
      takeWhile((result) => result.has_card && result.status === 'pending', true),
      catchError(() => EMPTY),
    );
  }

  private touch(): void {
    this.changes.update((value) => value + 1);
  }

  private post<T>(path: string, body: unknown): Observable<T> {
    return this.http.post<{ data: T }>(`${this.api}/${path}`, body).pipe(map(({ data }) => data));
  }

  private has(permission: string): boolean {
    const roles = this.auth.userRoles() ?? [];
    return (
      (this.auth.userPermissions() ?? []).includes(permission) ||
      roles.some((role) => role.toLowerCase() === 'super_admin')
    );
  }
}
