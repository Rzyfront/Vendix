import { DOCUMENT } from '@angular/common';
import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom, timeout } from 'rxjs';

import { StreamTicketService } from '../../../core/services/stream-ticket.service';
import { ToastService } from '../../components/toast/toast.service';
import { VendixPrintApiService } from './vendix-print-api.service';
import { PrintJob, PrintPanelEvent, PrintSummary, RouteFormat } from './vendix-print.models';

const TICK_MS = 60_000;
const DEBOUNCE_MS = 300;
const MAX_BACKOFF_MS = 30_000;
/** Imprimir espera esta consulta: nunca puede quedar colgada. */
const SUMMARY_TIMEOUT_MS = 8_000;
const FIRST_SUMMARY_WAIT_MS = 3_000;
const RECHECK_MS = 5 * 60_000;
/** Una impresión de varias hojas rechazadas se explica una sola vez. */
const REJECTED_AGAIN_MS = 10_000;
/** Una hoja que tarda más ya no se confirma con un aviso: está en la lista. */
const FOLLOW_MS = 2 * 60_000;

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
  private firstLoad: Promise<void> = Promise.resolve();
  private lastCheck = 0;
  private missingPrinterAt = 0;
  private missingRegisterAt = 0;
  private rejectedAt = 0;
  /** Hojas enviadas desde aquí que falta confirmar, por envío. */
  private following: { ids: Set<number>; until: number }[] = [];
  /** Las que ya salieron: el aviso puede llegar antes que la respuesta del envío. */
  private readonly printed = new Set<number>();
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
    this.firstLoad = this.refresh();
  }

  stop(): void {
    this.started = false;
    this.disconnect();
    this._summary.set(null);
    this.following = [];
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
    this.lastCheck = Date.now();
    let summary: PrintSummary;
    try {
      summary = await firstValueFrom(this.api.summary().pipe(timeout(SUMMARY_TIMEOUT_MS)));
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

  /**
   * ¿Este documento sale directo? Una tienda sin Vendix Print contesta al instante
   * y sin consultar. Recién abierta la pantalla espera un momento la primera respuesta.
   */
  async printsDirect(...formats: RouteFormat[]): Promise<boolean> {
    if (!this.started) return false;
    if (!this._summary()) {
      // Si la primera consulta falló se repite aquí: no saber no es «sin impresora».
      await Promise.race([
        this.firstLoad.then(() => (this._summary() ? undefined : this.refresh())),
        new Promise((resolve) => setTimeout(resolve, FIRST_SUMMARY_WAIT_MS)),
      ]);
    }
    if (formats.some((format) => this._summary()?.direct_formats.includes(format))) return true;
    // Quien dejó la pantalla abierta desde antes de vincular el primer equipo se
    // entera aquí, sin demorar esta impresión.
    if (Date.now() - this.lastCheck > RECHECK_MS) void this.refresh();
    return false;
  }

  isOffline(printerId: number): boolean {
    return this._summary()?.printers.find((p) => p.id === printerId)?.is_online === false;
  }

  /**
   * Avisa a qué equipo se envió y, cuando sale, que ya se imprimió. Si algún equipo
   * está desconectado, dice que todavía no va a salir. Con `message: null` calla si
   * todo va bien. Devuelve si mostró algo.
   */
  async announceSent(sent: PrintJob | PrintJob[], message?: string | null): Promise<boolean> {
    await this.refresh();
    const jobs = [sent].flat();
    const ids = new Set(jobs.map((job) => job.printer.id));
    const offline = new Set(
      (this._summary()?.printers ?? [])
        .filter((p) => ids.has(p.id) && !p.is_online)
        .map((p) => `«${p.agent_name}»`),
    );
    if (offline.size > 0) {
      const names = [...offline].join(' y ');
      this.toast.warning(
        offline.size === 1
          ? `${names} está desconectado. Saldrá solo si vuelve a conectarse en los próximos 30 minutos.`
          : `${names} están desconectados. Saldrá solo si vuelven a conectarse en los próximos 30 minutos.`,
        {
          title: 'Equipo desconectado',
          duration: 8000,
          action: { label: 'Ver opciones', onClick: () => this.issuesOpen.set(true) },
        },
      );
      return true;
    }
    if (message === null) return false;
    const places = this.agentNames([...ids]);
    this.toast.success(message ?? (places ? `Enviado a ${places}.` : 'Enviado a la impresora.'));
    this.follow(jobs);
    return true;
  }

  /** «Caja principal», o «Caja» y «Cocina» si la hoja sale en dos. */
  private agentNames(printerIds: number[]): string {
    const names = (this._summary()?.printers ?? [])
      .filter((p) => printerIds.includes(p.id) && p.agent_name)
      .map((p) => `«${p.agent_name}»`);
    return new Intl.ListFormat('es').format(new Set(names));
  }

  private follow(jobs: PrintJob[]): void {
    const now = Date.now();
    this.following = this.following.filter((group) => group.until > now);
    this.following.push({ ids: new Set(jobs.map((job) => job.id)), until: now + FOLLOW_MS });
    for (const { id, printer } of jobs) if (this.printed.has(id)) this.confirm(id, printer.id);
  }

  /** «Impreso», una vez por envío: cuando salió su última hoja. */
  private confirm(jobId: number, printerId: number): void {
    const group = this.following.find(({ ids }) => ids.has(jobId));
    if (!group) return;
    group.ids.delete(jobId);
    if (group.ids.size > 0) return;
    this.following = this.following.filter((other) => other !== group);
    if (group.until < Date.now()) return;
    // Pudo pasar al respaldo: se dice dónde salió de verdad.
    const place = this.agentNames([printerId]);
    this.toast.success(place ? `Impreso en ${place}.` : 'Impreso.');
  }

  /** Explica por qué se abrió el cuadro del navegador en una tienda que imprime directo. */
  announceMissingPrinter(): void {
    if (Date.now() - this.missingPrinterAt < RECHECK_MS) return;
    this.missingPrinterAt = Date.now();
    this.toast.warning(
      'Hay un área sin impresora: su comanda se imprime desde el navegador. Elige qué equipo la imprime en Configuración → Plantillas → Impresoras.',
      'Área sin impresora',
      6000,
    );
  }

  /** Lo mismo para una hoja de caja: no se sabe a qué caja va o esa no tiene impresora. */
  announceMissingRegister(): void {
    if (Date.now() - this.missingRegisterAt < RECHECK_MS) return;
    this.missingRegisterAt = Date.now();
    this.toast.warning(
      'Esta hoja se imprime desde el navegador. Para que salga directo, elige qué equipo la imprime en Configuración → Plantillas → Impresoras.',
      'Caja sin impresora',
      6000,
    );
  }

  /** Explica por qué se abrió el navegador aunque el documento tiene impresora. */
  announceRejected(): void {
    const again = Date.now() - this.rejectedAt < REJECTED_AGAIN_MS;
    this.rejectedAt = Date.now();
    if (again) return;
    this.toast.warning(
      'Vendix Print no pudo recibir el documento. Imprímelo desde el navegador.',
      'No salió por la impresora',
      6000,
    );
  }

  private announceIssues(): void {
    this.toast.show({
      variant: 'warning',
      title: 'Una impresión no salió',
      description: 'Puedes reintentar, usar otra impresora o imprimir desde el navegador.',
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
    if (event.type === 'print_job.updated' && event.data.status === 'printed') {
      if (this.printed.size > 200) this.printed.clear();
      this.printed.add(event.data.id);
      this.confirm(event.data.id, event.data.printer.id);
    }
    if (event.type !== 'ping') this.refreshSoon();
  }

  /** Una comanda de varias áreas avisa varias veces: se consulta una. */
  private refreshSoon(): void {
    clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => void this.refresh(), DEBOUNCE_MS);
  }
}
