import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { VendixPrintApiService } from '../../services/vendix-print/vendix-print-api.service';
import { VendixPrintLiveService } from '../../services/vendix-print/vendix-print-live.service';
import { PrintJob } from '../../services/vendix-print/vendix-print.models';
import { extractApiErrorMessage } from '../../../core/utils/api-error-handler';
import { EmptyStateComponent } from '../empty-state/empty-state.component';
import { IconComponent } from '../icon/icon.component';
import { ModalComponent } from '../modal/modal.component';
import { KitchenPrintLiveService } from '../../services/kitchen-print/kitchen-print-live.service';
import { KitchenPrintIssuesComponent } from './kitchen-print-issues.component';
import { PrintJobsListComponent } from './print-jobs-list.component';

const MAX_JOBS = 100;

/**
 * Aviso de falla de Vendix Print en cualquier pantalla del panel: una línea que
 * abre la lista para reintentar o usar otra impresora. No se puede ocultar
 * mientras haya algo sin resolver: una comanda perdida es un pedido perdido.
 * Sin equipos vinculados no pinta nada.
 */
@Component({
  selector: 'app-print-issues-notice',
  standalone: true,
  imports: [EmptyStateComponent, IconComponent, ModalComponent, KitchenPrintIssuesComponent, PrintJobsListComponent],
  template: `
    @if (live.issueCount() + kitchen.issues().length > 0) {
      <button
        type="button"
        class="flex h-9 w-full min-w-0 shrink-0 items-center gap-2 border-b border-warning/25 bg-warning/10 px-3 text-left text-xs text-text-primary transition-colors hover:bg-warning/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/20"
        data-testid="print-issues-notice"
        aria-haspopup="dialog"
        (click)="live.issuesOpen.set(true)"
      >
        <app-icon name="printer" [size]="14" class="shrink-0 text-warning" />
        <span class="min-w-0 flex-1 truncate" role="status">{{ text() }}</span>
        <span class="shrink-0 font-semibold underline">Resolver</span>
      </button>
    }
    <app-modal
      [isOpen]="live.issuesOpen()"
      (isOpenChange)="live.issuesOpen.set($event)"
      title="Impresiones sin resolver"
      size="md"
    >
      @if (kitchen.issues().length) {
        <!-- Como la lista de abajo: se baja al abrir. -->
        @defer (when live.issuesOpen()) {
          <app-kitchen-print-issues />
        } @placeholder {
          <p class="py-6 text-center text-sm text-text-secondary">Cargando…</p>
        } @error {
          <p class="py-6 text-center text-sm text-text-secondary" role="alert">
            No se pudo cargar la lista. Revisa el internet y recarga la página.
          </p>
        }
      }
      @if (error(); as message) {
        <app-empty-state
          size="sm"
          mode="error"
          title="No se pudo cargar"
          [description]="message"
          (retry)="load()"
        />
      } @else if (jobs().length) {
        <!-- Trae el motor de impresión: se baja al abrir la lista, no con el panel. -->
        @defer (on immediate) {
          <app-print-jobs-list [jobs]="jobs()" (changed)="load()" />
        } @placeholder {
          <p class="py-6 text-center text-sm text-text-secondary">Cargando…</p>
        } @error {
          <p class="py-6 text-center text-sm text-text-secondary" role="alert">
            No se pudo cargar la lista. Revisa el internet y recarga la página.
          </p>
        }
      } @else if (kitchen.issues().length) {
        <!-- Las comandas de arriba son todo lo que falta. -->
      } @else if (loaded()) {
        <app-empty-state
          size="sm"
          icon="check-circle"
          title="Todo salió"
          description="No hay impresiones por resolver."
          [showActionButton]="false"
        />
      } @else {
        <p class="py-6 text-center text-sm text-text-secondary">Cargando…</p>
      }
    </app-modal>
  `,
})
export class PrintIssuesNoticeComponent {
  private readonly api = inject(VendixPrintApiService);
  protected readonly live = inject(VendixPrintLiveService);
  protected readonly kitchen = inject(KitchenPrintLiveService);

  private readonly fetched = signal<PrintJob[]>([]);
  protected readonly loaded = signal(false);
  protected readonly error = signal<string | null>(null);
  private request = 0;

  /** Las que fallaron y las que esperan a un equipo desconectado. */
  protected readonly jobs = computed(() =>
    this.fetched().filter((job) => job.status !== 'pending' || this.live.isOffline(job.printer.id)),
  );

  protected readonly text = computed(() => {
    const summary = this.live.summary();
    const failed = summary?.needs_attention ?? 0;
    const waiting = summary?.waiting_offline ?? 0;
    const kitchen = this.kitchen.issues().length;
    const sheets = (n: number, one: string, many: string) =>
      n === 1 ? `1 impresión ${one}` : `${n} impresiones ${many}`;
    return [
      kitchen && (kitchen === 1 ? '1 comanda sin imprimir' : `${kitchen} comandas sin imprimir`),
      failed && sheets(failed, 'no salió', 'no salieron'),
      waiting &&
        sheets(waiting, 'espera a un equipo desconectado', 'esperan a un equipo desconectado'),
    ]
      .filter(Boolean)
      .join(' · ');
  });

  constructor() {
    effect(() => {
      const open = this.live.issuesOpen();
      this.live.changes();
      untracked(() => (open ? void this.load() : this.loaded.set(false)));
    });
  }

  protected async load(): Promise<void> {
    const request = ++this.request;
    try {
      const jobs = await firstValueFrom(
        this.api.jobs(MAX_JOBS, ['failed', 'needs_review', 'pending']),
      );
      if (request !== this.request) return;
      this.fetched.set(jobs);
      this.error.set(null);
    } catch (error) {
      if (request === this.request) this.error.set(extractApiErrorMessage(error));
    }
    if (request === this.request) this.loaded.set(true);
  }
}
