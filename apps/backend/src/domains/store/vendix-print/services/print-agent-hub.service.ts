import { Injectable, MessageEvent } from '@nestjs/common';
import { filter, interval, map, merge, Observable, of, Subject, takeWhile } from 'rxjs';
import { SseBusService } from '../../../../common/sse-bus/sse-bus.service';

export const PRINT_AGENT_BUS_CHANNEL = 'vendix-print-agent';
export const PRINT_PANEL_BUS_CHANNEL = 'vendix-print-panel';
const KEEP_ALIVE_MS = 25_000;

/**
 * `jobs`: hay trabajo por reclamar. `config`: cambiaron las impresoras.
 * `revoked`: el equipo ya no está vinculado (cierra la conexión).
 */
export type PrintAgentSignal = 'jobs' | 'config' | 'revoked';
const SIGNALS: readonly unknown[] = ['jobs', 'config', 'revoked'];

/** Lo que cambia en las pantallas de Vendix: una impresión o un equipo. */
export type PrintPanelEvent =
  | { type: 'print_job.updated'; data: { id: number; format_type: string | null } }
  | { type: 'print_agent.updated'; data: { id: number; linked?: true } }
  /** QUI-1484 — cambió la cola de comandas de ese pedido. */
  | { type: 'kitchen_print.updated'; data: { order_id: number } };

/** Suscripciones de este proceso, por equipo o por tienda. */
class Listeners<T> {
  private readonly byId = new Map<number, Set<Subject<T>>>();

  deliver(id: number, value: T): void {
    for (const subject of this.byId.get(id) ?? []) subject.next(value);
  }

  listen(id: number): Observable<T> {
    return new Observable<T>((observer) => {
      const subject = new Subject<T>();
      const set = this.byId.get(id) ?? new Set();
      set.add(subject);
      this.byId.set(id, set);
      const subscription = subject.subscribe(observer);
      return () => {
        subscription.unsubscribe();
        set.delete(subject);
        if (set.size === 0 && this.byId.get(id) === set) this.byId.delete(id);
      };
    });
  }
}

/**
 * Conexión en vivo con cada equipo y con las pantallas de la tienda. Las
 * pantallas tienen canal propio: el compartido de la tienda también lo leen el
 * KDS y órdenes, y ahí llegarían los títulos de tickets y facturas.
 *
 * A los equipos solo lleva avisos, nunca documentos: la app reclama los trabajos
 * por HTTP, así que perder un aviso no pierde nada (también consulta cada cierto
 * tiempo). Llega a los demás procesos por `SseBusService`.
 */
@Injectable()
export class PrintAgentHubService {
  private readonly agents = new Listeners<PrintAgentSignal>();
  private readonly panels = new Listeners<PrintPanelEvent>();

  // Sin `@Optional()`: si el módulo no trae el bus, la API no arranca en vez de
  // dejar sin avisos, en silencio, a los demás procesos. Solo falta en specs.
  constructor(private readonly bus?: SseBusService) {
    this.bus?.register(PRINT_AGENT_BUS_CHANNEL, (data) => {
      const message = data as { agent_id?: unknown; signal?: unknown } | null;
      if (!Number.isInteger(message?.agent_id)) return;
      if (!SIGNALS.includes(message?.signal)) return;
      this.agents.deliver(message!.agent_id as number, message!.signal as PrintAgentSignal);
    });
    this.bus?.register(PRINT_PANEL_BUS_CHANNEL, (data) => {
      const message = data as { store_id?: unknown; event?: PrintPanelEvent } | null;
      if (!Number.isInteger(message?.store_id) || !message?.event?.data) return;
      this.panels.deliver(message.store_id as number, message.event);
    });
  }

  notify(agentId: number, signal: PrintAgentSignal): void {
    this.agents.deliver(agentId, signal);
    this.bus?.publish(PRINT_AGENT_BUS_CHANNEL, { agent_id: agentId, signal });
  }

  /** Avisa a las pantallas abiertas de la tienda. */
  notifyPanel(storeId: number, event: PrintPanelEvent): void {
    this.panels.deliver(storeId, event);
    this.bus?.publish(PRINT_PANEL_BUS_CHANNEL, { store_id: storeId, event });
  }

  /** `canSee` decide por persona qué avisos le llegan. */
  panelStream(
    storeId: number,
    canSee: (event: PrintPanelEvent) => boolean,
  ): Observable<MessageEvent> {
    return merge(
      this.panels.listen(storeId).pipe(filter(canSee)),
      interval(KEEP_ALIVE_MS).pipe(map(() => ({ type: 'ping' as const }))),
    ).pipe(map((data) => ({ data })));
  }

  /** Arranca con `jobs` para que la app reclame lo que quedó pendiente. */
  stream(agentId: number): Observable<MessageEvent> {
    return merge(
      of<PrintAgentSignal>('jobs'),
      this.agents.listen(agentId),
      interval(KEEP_ALIVE_MS).pipe(map(() => 'ping' as const)),
    ).pipe(
      takeWhile((type) => type !== 'revoked', true),
      map((type) => ({ data: { type } })),
    );
  }
}
