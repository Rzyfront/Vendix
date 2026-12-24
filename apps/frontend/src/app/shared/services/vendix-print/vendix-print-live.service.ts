import { DOCUMENT } from '@angular/common';
import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { StreamTicketService } from '../../../core/services/stream-ticket.service';
import { ToastService } from '../../components/toast/toast.service';
import { VendixPrintApiService } from './vendix-print-api.service';
import { PrintJob, PrintPanelEvent, PrintSummary } from './vendix-print.models';

const TICK_MS = 60_000;
const DEBOUNCE_MS = 300;
const MAX_BACKOFF_MS = 30_000;

/**
 * Estado vivo de Vendix Print en el panel: qué impresoras hay, qué no salió y qué
 * equipo está desconectado.
 *
 * Una tienda sin equipos vinculados solo hace UNA consulta al entrar: la conexión
 * en vivo y el repaso por minuto arrancan cuando hay algo que vigilar, o mientras
 * la pantalla de Vendix Print está abierta (`watch`).
 */
@Injectable({ providedIn: 'root' })
export class VendixPrintLiveService {
  private readonly api = inject(VendixPrintApiService);
  private readonly streamTicket = inject(StreamTicketService);
  private readonly toast = inject(ToastService);
  private readonly document = inject(DOCUMENT);

  private readonly _summary = signal<PrintSummary | null>(null);
  readonly summary = this._summary.asReadonly();
  /** Sube con cada cambio: las pantallas abiertas vuelven a pedir lo suyo. */
  readonly changes = signal(0);
  /** Último equipo que usó un código de vinculación. */
  readonly linkedAgent = signal<{ id: number } | null>(null);
  readonly issuesOpen = signal(false);

  readonly issueCount = computed(() => {
    const summary = this._summary();
    return summary ? summary.needs_attention + summary.waiting_offline : 0;
  });

  private started = false;
  private watchers = 0;
  /** Cambia al parar o reconectar: lo que llegue de antes se ignora. */
  private generation = 0;
  private source: EventSource | null = null;
  private connecting = false;
  private attempt = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private tickTimer?: ReturnType<typeof setInterval>;

  /** La llama el panel al entrar a una tienda, si la persona puede imprimir. */
  start(): void {
    this.stop();
    this.started = true;
    this.syncConnection();
    void this.refresh();
  }

  stop(): void {
    this.started = false;
    this.disconnect();
    this._summary.set(null);
    this.issuesOpen.set(false);
  }

  /** Mantiene la conexión en vivo aunque todavía no haya equipos. Devuelve cómo soltarla. */
  watch(): () => void {
    this.watchers++;
    this.syncConnection();
    return () => {
      this.watchers--;
      this.syncConnection();
    };
  }

  async refresh(): Promise<void> {
    if (!this.started) return;
    const generation = this.generation;
    let summary: PrintSummary;
    try {
      summary = await firstValueFrom(this.api.summary());
    } catch {
      // Sin respuesta se queda lo último que se supo; nunca estorba al panel.
      return;
    }
    if (!this.started || generation !== this.generation) return;
    // Solo se avisa lo que falló: una hoja que espera a un equipo desconectado no
    // es una falla. La cuenta la línea del panel y se lo dice `announceSent` a quien la envió.
    const before = this._summary()?.needs_attention;
    this._summary.set(summary);
    this.changes.update((n) => n + 1);
    this.syncConnection();
    if (before !== undefined && summary.needs_attention > before && !this.issuesOpen()) {
      this.announceIssues();
    }
  }

  isOffline(printerId: number): boolean {
    return this._summary()?.printers.find((p) => p.id === printerId)?.is_online === false;
  }

  /** Avisa que se envió o, si el equipo está desconectado, que todavía no va a salir. */
  async announceSent(job: PrintJob, message = 'Enviado a la impresora.'): Promise<void> {
    await this.refresh();
    const printer = this._summary()?.printers.find((p) => p.id === job.printer.id);
    if (printer?.is_online === false) {
      this.toast.warning(
        `«${printer.agent_name}» está desconectado. Saldrá solo si vuelve a conectarse en los próximos 30 minutos.`,
        'Equipo desconectado',
      );
    } else {
      this.toast.success(message);
    }
  }

  private announceIssues(): void {
    this.toast.show({
      variant: 'warning',
      title: 'Una impresión no salió',
      description: 'Puedes reintentar o usar otra impresora.',
      duration: 8000,
      action: { label: 'Resolver', onClick: () => this.issuesOpen.set(true) },
    });
  }

  // ------------------------------------------------------------ conexión en vivo

  private syncConnection(): void {
    const summary = this._summary();
    const needed =
      this.started && (this.watchers > 0 || !!summary?.printers.length || this.issueCount() > 0);
    if (!needed) return this.disconnect();
    this.tickTimer ??= setInterval(() => {
      if (!this.document.hidden) void this.refresh();
    }, TICK_MS);
    if (!this.source && !this.connecting && !this.retryTimer) void this.connect();
  }

  private disconnect(): void {
    this.generation++;
    clearInterval(this.tickTimer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.debounceTimer);
    this.tickTimer = this.retryTimer = this.debounceTimer = undefined;
    this.source?.close();
    this.source = null;
    this.connecting = false;
    this.attempt = 0;
  }

  private async connect(): Promise<void> {
    const generation = this.generation;
    this.connecting = true;
    let url: string;
    try {
      // Pase de un solo uso en cada conexión: la sesión nunca va en la dirección.
      url = await this.streamTicket.streamUrl(`${this.api.baseUrl}/stream`);
    } catch (error) {
      if (generation !== this.generation) return;
      this.connecting = false;
      if (!this.streamTicket.isAuthError(error)) this.reconnectLater();
      return;
    }
    if (generation !== this.generation) return;
    this.connecting = false;
    const source = new EventSource(url);
    this.source = source;
    source.onopen = () => {
      // Lo que pasó mientras no había conexión no se vuelve a avisar.
      if (this.attempt > 0) this.refreshSoon();
      this.attempt = 0;
    };
    source.onmessage = (event: MessageEvent<string>) => {
      if (this.source === source) this.receive(event.data);
    };
    source.onerror = () => {
      source.close();
      if (this.source !== source) return;
      this.source = null;
      this.reconnectLater();
    };
  }

  private reconnectLater(): void {
    const delay = Math.min(1000 * 2 ** this.attempt++, MAX_BACKOFF_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.connect();
    }, delay);
  }

  private receive(raw: string): void {
    let event: PrintPanelEvent;
    try {
      event = JSON.parse(raw) as PrintPanelEvent;
    } catch {
      return;
    }
    if (event.type === 'print_agent.updated' && event.data.linked) {
      this.linkedAgent.set({ id: event.data.id });
    }
    if (event.type !== 'ping') this.refreshSoon();
  }

  /** Una comanda de varias áreas avisa varias veces: se consulta una. */
  private refreshSoon(): void {
    clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => void this.refresh(), DEBOUNCE_MS);
  }
}
