import { Injectable, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

import { environment } from '../../../../../../environments/environment';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../core/utils/parse-api-error';

export const SELLER_CODE_REQUIRED_MESSAGE =
  'Escribe el código de vendedor para cobrar';

/** Pausa de digitación antes de buscar a quién pertenece el código. */
const LOOKUP_DELAY_MS = 300;

interface ApiEnvelope<T> {
  data: T;
}

/**
 * QUI-1284 · Código de vendedor de la venta en curso. Un solo estado para todo
 * el cobro: lo escribe el campo, lo leen el cobro y los envíos al servidor, y se
 * limpia al terminar. Aquí solo se muestra a quién pertenece el código; quien
 * decide el vendedor es el servidor.
 */
@Injectable({ providedIn: 'root' })
export class PosSellerCodeService {
  private readonly http = inject(HttpClient);
  private readonly settings = inject(StoreSettingsFacade);

  /** «Registrar ventas con código de vendedor». */
  readonly enabled = computed(
    () => this.settings.pos()?.seller_code_enabled === true,
  );
  /** La orden guardada que se cobra no tiene vendedor: el código se ofrece, no se exige. */
  private readonly optionalForOrder = signal(false);
  /** «Exigir el código para registrar ventas»; sin la principal no aplica. */
  readonly required = computed(
    () =>
      this.enabled() &&
      !this.optionalForOrder() &&
      this.settings.pos()?.seller_code_required === true,
  );

  readonly code = signal('');
  /** Nombre del dueño del código, ya confirmado por el servidor. */
  readonly sellerName = signal<string | null>(null);
  readonly error = signal<string | null>(null);
  readonly checking = signal(false);

  /** Vendedor que ya trae la orden retomada: no se vuelve a pedir. */
  readonly orderSellerName = signal<string | null>(null);
  /** La venta en curso admite digitar un código (función encendida y sin vendedor previo). */
  readonly asks = computed(() => this.enabled() && this.acceptsCode());
  private readonly acceptsCode = signal(true);

  /** Se puede cobrar: no hay código por confirmar ni falta uno obligatorio. */
  readonly ready = computed(() => {
    if (!this.asks()) return true;
    return this.code() ? this.sellerName() !== null : !this.required();
  });

  private lookup = 0;
  private orderLookup = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  setCode(raw: string): void {
    const code = raw.trim().toUpperCase();
    if (code === this.code()) return;
    this.cancelLookup();
    this.code.set(code);
    this.sellerName.set(null);
    this.error.set(null);
    if (code) {
      this.timer = setTimeout(() => void this.confirm(), LOOKUP_DELAY_MS);
    }
  }

  /**
   * Busca al dueño del código. Devuelve `true` si la venta puede seguir; si no,
   * deja el motivo en `error`.
   */
  async confirm(): Promise<boolean> {
    if (this.ready()) return true;
    const code = this.code();
    if (!code) {
      this.error.set(SELLER_CODE_REQUIRED_MESSAGE);
      return false;
    }
    this.cancelLookup();
    const lookup = this.lookup;
    this.error.set(null);
    this.checking.set(true);
    try {
      const { data } = await firstValueFrom(
        this.http.get<
          ApiEnvelope<{ first_name: string; last_name: string }>
        >(`${environment.apiUrl}/store/users/seller-by-code`, {
          params: { code },
        }),
      );
      if (lookup !== this.lookup) return false;
      this.sellerName.set(`${data.first_name} ${data.last_name}`.trim());
      return true;
    } catch (error) {
      if (lookup === this.lookup) {
        this.error.set(parseApiError(error).userMessage);
      }
      return false;
    } finally {
      if (lookup === this.lookup) this.checking.set(false);
    }
  }

  /**
   * Prepara el campo para una venta nueva (`orderId` null) o una orden guardada.
   * La orden que ya tiene vendedor lo muestra y no pide código. Si no lo tiene
   * (p. ej. una reserva en línea) lo ofrece sin exigirlo; una cuenta de mesa
   * abierta por el comensal sí sigue la exigencia (`askWithoutSeller`). Con la
   * función apagada no consulta nada.
   */
  async useOrder(orderId: number | null, askWithoutSeller = false): Promise<void> {
    const lookup = ++this.orderLookup;
    this.orderSellerName.set(null);
    this.optionalForOrder.set(false);
    if (!this.enabled() || orderId == null) {
      this.acceptsCode.set(true);
      return;
    }
    this.acceptsCode.set(false);
    let seller: { name: string } | null = null;
    try {
      const { data } = await firstValueFrom(
        this.http.get<ApiEnvelope<{ seller?: { name: string } | null; seller_inactive?: boolean }>>(
          `${environment.apiUrl}/store/orders/${orderId}`,
        ),
      );
      // QUI-1341 — un vendedor inactivo no pasa a la venta que reemplaza esta orden.
      seller = data.seller_inactive ? null : (data.seller ?? null);
    } catch {
      // Sin respuesta se ofrece el campo: el servidor ignora el código si la
      // orden ya tiene vendedor.
    }
    if (lookup !== this.orderLookup) return;
    this.orderSellerName.set(seller?.name || null);
    this.optionalForOrder.set(!seller && !askWithoutSeller);
    this.acceptsCode.set(!seller);
  }

  /** Lo que viaja con la venta; vacío con la función apagada o sin código. */
  payload(): { seller_code?: string } {
    const code = this.asks() ? this.code() : '';
    return code ? { seller_code: code } : {};
  }

  /** Al terminar la venta: la siguiente empieza sin vendedor. */
  clear(): void {
    this.cancelLookup();
    this.code.set('');
    this.sellerName.set(null);
    this.error.set(null);
  }

  private cancelLookup(): void {
    this.lookup++;
    this.checking.set(false);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
