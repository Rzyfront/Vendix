import { HttpClient } from '@angular/common/http';
import { Injectable, Injector, computed, effect, inject, signal, untracked } from '@angular/core';
import { Observable, firstValueFrom, map, retry, timeout } from 'rxjs';

import { environment } from '../../../../environments/environment';
import { ToastService } from '../../components/toast/toast.service';
import { VendixPrintLiveService } from '../vendix-print/vendix-print-live.service';

/** Una comanda que debía salir sola y sigue sin imprimir. */
export interface KitchenPrintIssue {
  id: number;
  order_id: number;
  order_number: string | null;
  kind: 'comanda' | 'correction' | 'cancelled';
  status: 'pending' | 'waiting' | 'failed';
  error_code: string | null;
  error_message: string | null;
  created_at: string;
}

export interface KitchenPrintStatus {
  /** «Enviar a cocina al pedir» encendido. */
  enabled: boolean;
  /** La comanda la imprime el servidor (cocina física, o híbrida «Al enviar»). */
  prints: boolean;
  /** Vendix Print tiene impresora para todas las comandas: por área, general o la de la caja. */
  printer_ready: boolean;
  /** Áreas sin impresora cuando otras sí tienen. */
  areas_without_printer?: string[];
  device: { name: string; is_this: boolean; is_online: boolean } | null;
  issues: KitchenPrintIssue[];
}

interface KitchenPrintClaim {
  id: number;
  claim_id: string;
  document_id: string;
}

type OrderPrintState = 'printed' | 'pending' | 'failed' | null;

const DEVICE_KEY = 'vendix.kitchen-print-device';
const CLAIM_MS = 10_000;
const STATUS_MS = 60_000;
const REQUEST_MS = 15_000;
/** Cuándo se le pregunta a cocina si la comanda de quien pidió ya salió. */
const FOLLOW_MS = [3_000, 6_000, 12_000, 30_000];

/** Clave de este navegador. Sin almacenamiento, el equipo no se puede marcar. */
export function kitchenPrintDeviceKey(): string | null {
  try {
    const saved = localStorage.getItem(DEVICE_KEY);
    if (saved) return saved;
    const key = crypto.randomUUID();
    localStorage.setItem(DEVICE_KEY, key);
    return key;
  } catch {
    return null;
  }
}

/**
 * QUI-1484 — comandas que salen solas donde está la impresora. Con «Enviar a
 * cocina al pedir» encendido: el equipo marcado imprime lo que espera, cualquier
 * pantalla ve lo que no salió, y quien pidió se entera si ya salió. Apagado no
 * consulta nada.
 */
@Injectable({ providedIn: 'root' })
export class KitchenPrintLiveService {
  private readonly http = inject(HttpClient);
  private readonly live = inject(VendixPrintLiveService);
  private readonly toast = inject(ToastService);
  private readonly injector = inject(Injector);
  private readonly baseUrl = `${environment.apiUrl}/store/kitchen-print`;

  private readonly _status = signal<KitchenPrintStatus | null>(null);
  readonly status = this._status.asReadonly();
  readonly issues = computed(() => this._status()?.issues ?? []);
  readonly isPrintingDevice = computed(() => this._status()?.device?.is_this === true);

  private readonly started = signal(false);
  private generation = 0;
  private releaseLive?: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private lastStatus = 0;
  private printing = false;

  constructor() {
    // Cada aviso en vivo de impresión llega aquí ya agrupado.
    effect(() => {
      this.live.changes();
      if (this.started()) untracked(() => void this.refresh());
    });
  }

  /** La llama el panel con la opción encendida, si la persona puede imprimir. */
  start(): void {
    if (this.started()) return;
    this.generation++;
    this.releaseLive = this.live.watch();
    this.timer = setInterval(() => this.tick(), CLAIM_MS);
    this.started.set(true);
  }

  stop(): void {
    if (!this.started()) return;
    this.generation++;
    this.started.set(false);
    clearInterval(this.timer);
    this.releaseLive?.();
    this._status.set(null);
  }

  async refresh(): Promise<void> {
    const generation = this.generation;
    this.lastStatus = Date.now();
    try {
      const status = await this.fetchStatus();
      if (generation === this.generation) this._status.set(status);
    } catch {
      // Sin respuesta se queda lo último que se supo.
      return;
    }
    if (generation === this.generation) await this.printWaiting();
  }

  /** Para Configuración: quién imprime, aunque el panel aún no vigile. */
  async fetchStatus(): Promise<KitchenPrintStatus> {
    const key = kitchenPrintDeviceKey();
    return this.call(
      this.http.get<{ data: KitchenPrintStatus }>(`${this.baseUrl}/status`, {
        params: key ? { device_key: key } : {},
      }),
    );
  }

  /** «Este equipo imprime las comandas». */
  async setThisDevice(on: boolean, name: string): Promise<KitchenPrintStatus> {
    const device_key = kitchenPrintDeviceKey();
    if (!device_key) throw new Error('Este navegador no guarda datos: no se puede marcar.');
    const status = await this.call(
      on
        ? this.http.put<{ data: KitchenPrintStatus }>(`${this.baseUrl}/device`, { device_key, name })
        : this.http.delete<{ data: KitchenPrintStatus }>(`${this.baseUrl}/device`, {
            params: { device_key },
          }),
    );
    if (this.started()) {
      this._status.set(status);
      void this.printWaiting();
    }
    return status;
  }

  // ----------------------------------------------------------------- imprimir

  private tick(): void {
    if (Date.now() - this.lastStatus >= STATUS_MS) void this.refresh();
    else void this.printWaiting();
  }

  /** El equipo marcado saca lo que espera, de a una: reclama la siguiente al terminar. */
  private async printWaiting(): Promise<void> {
    const key = kitchenPrintDeviceKey();
    if (!this.started() || !this.isPrintingDevice() || this.printing || !key) return;
    this.printing = true;
    try {
      let tasks: KitchenPrintClaim[];
      do {
        const claimed = await this.call(
          this.http.post<{ data: { is_device: boolean; tasks: KitchenPrintClaim[] } }>(
            `${this.baseUrl}/device/claim`,
            { device_key: key },
          ),
        );
        if (!claimed.is_device) this.lastStatus = 0;
        tasks = claimed.tasks;
        for (const task of tasks) await this.print(task);
      } while (tasks.length > 0 && this.started());
    } catch {
      // Lo que no se alcanzó a reclamar sigue esperando.
    } finally {
      this.printing = false;
    }
  }

  /** «Imprimir en este equipo». Devuelve si salió. */
  async printHere(id: number): Promise<boolean> {
    const claim = await this.call(
      this.http.post<{ data: KitchenPrintClaim }>(`${this.baseUrl}/tasks/${id}/take`, {}),
    );
    const printed = await this.print(claim);
    await this.refresh();
    return printed;
  }

  retry(id: number): Promise<void> {
    return this.act(id, 'retry');
  }

  confirmPrinted(id: number): Promise<void> {
    return this.act(id, 'confirm-printed');
  }

  discard(id: number): Promise<void> {
    return this.act(id, 'discard');
  }

  private async act(id: number, action: string): Promise<void> {
    await this.call(this.http.post<{ data: null }>(`${this.baseUrl}/tasks/${id}/${action}`, {}));
    await this.refresh();
  }

  private async print(claim: KitchenPrintClaim): Promise<boolean> {
    let ok = false;
    let error: string | undefined;
    try {
      // El motor de impresión se baja al imprimir, no con el panel.
      const { DocumentPrintService } = await import('../print/document-print.service');
      const result = await this.injector.get(DocumentPrintService).printGatewayBatch({
        formatType: 'kitchen_ticket',
        documentIds: [claim.document_id],
        timeoutMs: 30_000,
        browserOnly: true,
      });
      ok = !!result && result.failedIds.length === 0;
      if (!ok) error = 'No se pudo preparar la comanda en el equipo que imprime.';
    } catch (cause) {
      error = cause instanceof Error ? cause.message.slice(0, 300) : undefined;
    }
    try {
      // Sin esta respuesta queda «por verificar»: nunca se imprime otra vez sola.
      await firstValueFrom(
        this.http
          .post(`${this.baseUrl}/tasks/${claim.id}/finish`, {
            claim_id: claim.claim_id,
            ok,
            ...(error && { error }),
          })
          .pipe(timeout(REQUEST_MS), retry({ count: 3, delay: 2_000 })),
      );
    } catch {
      // El servidor lo pregunta al vencer la reserva.
    }
    return ok;
  }

  // -------------------------------------------------------------- quien pidió

  /**
   * Le dice a quien pidió si la comanda ya salió. Su equipo no abre ninguna
   * ventana de impresión. No hace nada si la comanda no la imprime el servidor.
   * `ticketIds`: las comandas de ese envío; vacío, todas las del pedido.
   */
  async follow(orderId: number, ticketIds: number[] = []): Promise<void> {
    const generation = this.generation;
    for (const wait of FOLLOW_MS) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (!this.started() || generation !== this.generation) return;
      let state: OrderPrintState;
      try {
        ({ state } = await this.call(
          this.http.get<{ data: { state: OrderPrintState } }>(`${this.baseUrl}/orders/${orderId}`, {
            params: ticketIds.length ? { ticket_ids: ticketIds.join(',') } : {},
          }),
        ));
      } catch {
        continue;
      }
      if (state === null) return;
      if (state === 'printed') {
        this.toast.success('La comanda ya salió.');
        return;
      }
      if (state === 'failed') break;
    }
    void this.refresh();
    this.toast.show({
      variant: 'warning',
      title: 'Comanda sin imprimir',
      description: 'El pedido está en cocina, pero la comanda no ha salido.',
      duration: 8000,
      action: { label: 'Resolver', onClick: () => this.live.issuesOpen.set(true) },
    });
  }

  private call<T>(request: Observable<{ data: T }>): Promise<T> {
    return firstValueFrom(
      request.pipe(
        timeout(REQUEST_MS),
        map((response) => response.data),
      ),
    );
  }
}
