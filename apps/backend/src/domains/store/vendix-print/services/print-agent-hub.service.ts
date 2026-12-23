import { Injectable, MessageEvent, Optional } from '@nestjs/common';
import { interval, map, merge, Observable, of, Subject, takeWhile } from 'rxjs';
import { SseBusService } from '../../../../common/sse-bus/sse-bus.service';

export const PRINT_AGENT_BUS_CHANNEL = 'vendix-print-agent';
const KEEP_ALIVE_MS = 25_000;

/**
 * `jobs`: hay trabajo por reclamar. `config`: cambiaron las impresoras.
 * `revoked`: el equipo ya no está vinculado (cierra la conexión).
 */
export type PrintAgentSignal = 'jobs' | 'config' | 'revoked';
const SIGNALS: readonly unknown[] = ['jobs', 'config', 'revoked'];

/**
 * Conexión en vivo con cada equipo. Solo lleva avisos, nunca documentos: la app
 * reclama los trabajos por HTTP, así que perder un aviso no pierde nada (también
 * consulta cada cierto tiempo). Llega a los demás procesos por `SseBusService`.
 */
@Injectable()
export class PrintAgentHubService {
  private readonly subscribers = new Map<number, Set<Subject<PrintAgentSignal>>>();

  constructor(@Optional() private readonly bus?: SseBusService) {
    this.bus?.register(PRINT_AGENT_BUS_CHANNEL, (data) => {
      const message = data as { agent_id?: unknown; signal?: unknown } | null;
      if (!Number.isInteger(message?.agent_id)) return;
      if (!SIGNALS.includes(message?.signal)) return;
      this.deliver(message!.agent_id as number, message!.signal as PrintAgentSignal);
    });
  }

  notify(agentId: number, signal: PrintAgentSignal): void {
    this.deliver(agentId, signal);
    this.bus?.publish(PRINT_AGENT_BUS_CHANNEL, { agent_id: agentId, signal });
  }

  /** Arranca con `jobs` para que la app reclame lo que quedó pendiente. */
  stream(agentId: number): Observable<MessageEvent> {
    const signals = new Observable<PrintAgentSignal>((observer) => {
      const subject = new Subject<PrintAgentSignal>();
      const set = this.subscribers.get(agentId) ?? new Set();
      set.add(subject);
      this.subscribers.set(agentId, set);
      const subscription = subject.subscribe(observer);
      return () => {
        subscription.unsubscribe();
        set.delete(subject);
        if (set.size === 0 && this.subscribers.get(agentId) === set) {
          this.subscribers.delete(agentId);
        }
      };
    });
    return merge(
      of<PrintAgentSignal>('jobs'),
      signals,
      interval(KEEP_ALIVE_MS).pipe(map(() => 'ping' as const)),
    ).pipe(
      takeWhile((type) => type !== 'revoked', true),
      map((type) => ({ data: { type } })),
    );
  }

  private deliver(agentId: number, signal: PrintAgentSignal): void {
    for (const subject of this.subscribers.get(agentId) ?? []) subject.next(signal);
  }
}
