import { Injectable, Injector, computed, effect, inject, untracked } from '@angular/core';
import { firstValueFrom, retry, timeout } from 'rxjs';

import { savedPrintDeviceKey } from './print-device';
import { VendixPrintApiService } from './vendix-print-api.service';
import { VendixPrintLiveService } from './vendix-print-live.service';
import { ClaimedPrintJob } from './vendix-print.models';

/** También le dice al servidor que este equipo sigue abierto. */
const CLAIM_MS = 10_000;
const REQUEST_MS = 15_000;

/**
 * QUI-1494 — este navegador como un equipo más que imprime: saca lo que la tienda le
 * asignó, de a una hoja, con la sesión de quien lo usa. Si este navegador no es un
 * equipo, no consulta nada. Lo crea el panel de la tienda.
 */
@Injectable({ providedIn: 'root' })
export class BrowserPrintStationService {
  private readonly api = inject(VendixPrintApiService);
  private readonly live = inject(VendixPrintLiveService);
  private readonly injector = inject(Injector);
  private readonly isStation = computed(() => !!this.live.summary()?.this_agent);
  private timer?: ReturnType<typeof setInterval>;
  private printing = false;

  constructor() {
    effect(() => {
      const on = this.isStation();
      this.live.changes();
      untracked(() => {
        if (!on) return this.stop();
        this.timer ??= setInterval(() => void this.printWaiting(), CLAIM_MS);
        void this.printWaiting();
      });
    });
  }

  private stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** De a una: la siguiente se pide cuando esta terminó, y su plazo no corre antes. */
  private async printWaiting(): Promise<void> {
    const key = savedPrintDeviceKey();
    if (!key || this.printing) return;
    this.printing = true;
    try {
      let jobs: ClaimedPrintJob[];
      do {
        ({ jobs } = await firstValueFrom(this.api.claimInBrowser(key).pipe(timeout(REQUEST_MS))));
        for (const job of jobs) await this.print(job, key);
      } while (jobs.length > 0 && this.isStation());
    } catch {
      // Lo que no se alcanzó a pedir sigue en la cola.
    } finally {
      this.printing = false;
    }
  }

  private async print(job: ClaimedPrintJob, key: string): Promise<void> {
    let started = false;
    try {
      if (!job.html) throw new Error('La hoja llegó vacía.');
      // El motor de impresión se baja al imprimir, no con el panel.
      const { DocumentPrintService } = await import('../print/document-print.service');
      const printer = this.injector.get(DocumentPrintService);
      const { can_print } = await firstValueFrom(
        this.api.startInBrowser(job, key).pipe(timeout(REQUEST_MS)),
      );
      if (!can_print) return;
      started = true;
      // La hoja pudo armarla otra persona: se imprime aislada, sin ejecutar nada.
      await printer.printGatewayHtml(job.html, job.copies, { sandbox: true });
      await this.finish(job, key, { result: 'printed' });
    } catch (error) {
      const error_message = error instanceof Error ? error.message.slice(0, 300) : undefined;
      // Antes de empezar es seguro que no salió; después, nadie sabe: se pregunta.
      await this.finish(job, key, started ? { result: 'unknown' } : { result: 'failed', error_message });
    }
  }

  /** Sin esta respuesta queda «por verificar»: nunca se imprime otra vez sola. */
  private async finish(
    job: ClaimedPrintJob,
    key: string,
    outcome: { result: 'printed' | 'failed' | 'unknown'; error_message?: string },
  ): Promise<void> {
    try {
      await firstValueFrom(
        this.api
          .finishInBrowser(job, key, outcome)
          .pipe(timeout(REQUEST_MS), retry({ count: 3, delay: 2_000 })),
      );
    } catch {
      // El servidor lo pregunta al vencer la reserva.
    }
  }
}
