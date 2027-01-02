import { Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { firstValueFrom, timeout } from 'rxjs';

import { VendixPrintApiService } from '../../services/vendix-print/vendix-print-api.service';
import { VendixPrintLiveService } from '../../services/vendix-print/vendix-print-live.service';
import { PrintJob } from '../../services/vendix-print/vendix-print.models';
import { extractApiErrorMessage } from '../../../core/utils/api-error-handler';
import { ButtonComponent } from '../button/button.component';
import { ConfirmData, DialogService } from '../dialog/dialog.service';
import { EmptyStateComponent } from '../empty-state/empty-state.component';
import { IconComponent } from '../icon/icon.component';
import { ModalComponent } from '../modal/modal.component';
import { ToastService } from '../toast/toast.service';
import { KitchenPrintLiveService } from '../../services/kitchen-print/kitchen-print-live.service';
import { KitchenPrintIssuesComponent } from './kitchen-print-issues.component';
import { PrintJobsListComponent } from './print-jobs-list.component';

const MAX_JOBS = 100;
/** «Descartar todo»: cuántas a la vez y cuánto se espera cada respuesta. */
const DISCARD_AT_ONCE = 5;
const DISCARD_TIMEOUT_MS = 15_000;
/** Un doble toque en la primera confirmación no puede aceptar también la segunda. */
const SECOND_CONFIRM_MS = 400;

/**
 * Aviso de falla de Vendix Print en cualquier pantalla del panel: una línea que
 * abre la lista para reintentar o usar otra impresora. No se puede ocultar
 * mientras haya algo sin resolver: una comanda perdida es un pedido perdido.
 * Sin equipos vinculados no pinta nada.
 */
@Component({
  selector: 'app-print-issues-notice',
  standalone: true,
  imports: [ButtonComponent, EmptyStateComponent, IconComponent, ModalComponent, KitchenPrintIssuesComponent, PrintJobsListComponent],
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
      @if (total() || discarding() === 'working') {
        <div class="flex justify-end border-b border-border pb-3">
          <app-button
            size="sm"
            variant="danger"
            data-testid="discard-all-prints"
            [disabled]="discarding() !== null"
            [loading]="discarding() === 'working'"
            [showTextWhileLoading]="true"
            (clicked)="discardAll()"
            >{{
              discarding() === 'working' ? 'Descartando…' : 'Descartar todo (' + total() + ')'
            }}</app-button
          >
        </div>
      }
      <!-- Mientras se descarta todo, no se puede reintentar una de la lista. -->
      <div
        [attr.inert]="discarding() ? '' : null"
        [attr.aria-busy]="discarding() === 'working'"
        [class.opacity-60]="discarding() === 'working'"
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
      </div>
    </app-modal>
  `,
})
export class PrintIssuesNoticeComponent {
  private readonly api = inject(VendixPrintApiService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  protected readonly live = inject(VendixPrintLiveService);
  protected readonly kitchen = inject(KitchenPrintLiveService);

  private readonly fetched = signal<PrintJob[]>([]);
  protected readonly loaded = signal(false);
  protected readonly error = signal<string | null>(null);
  private request = 0;
  private loadedChanges = -1;
  private destroyed = false;

  /** Las que fallaron y las que esperan a un equipo desconectado. */
  protected readonly jobs = computed(() =>
    this.fetched().filter((job) => job.status !== 'pending' || this.live.isOffline(job.printer.id)),
  );

  /** Lo que se ve en la lista: es lo que descarta «Descartar todo». */
  protected readonly total = computed(
    () => this.kitchen.issues().length + (this.error() ? 0 : this.jobs().length),
  );
  protected readonly discarding = signal<'asking' | 'working' | null>(null);
  private readonly working = computed(() => this.discarding() === 'working');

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
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
    });
    effect(() => {
      const open = this.live.issuesOpen();
      const changes = this.live.changes();
      const working = this.working();
      untracked(() => {
        if (!open) {
          this.loaded.set(false);
          this.loadedChanges = -1;
          return;
        }
        if (working || (this.loaded() && changes === this.loadedChanges)) return;
        void this.load();
      });
    });
  }

  /** Pide dos confirmaciones y descarta solo lo que se veía al tocar el botón. */
  protected async discardAll(): Promise<void> {
    if (this.discarding() || !this.total()) return;
    const tickets = this.kitchen.issues().map(({ id }) => id);
    const jobs = this.error() ? [] : this.jobs().map(({ id }) => id);
    this.discarding.set('asking');
    try {
      if (!(await this.confirmTwice(tickets.length, jobs.length)) || this.destroyed) return;
      this.discarding.set('working');
      const failedTickets = await this.discardEach(tickets, (id) => this.kitchen.discard(id));
      const failedJobs = await this.discardEach(jobs, (id) =>
        firstValueFrom(this.api.cancel(id).pipe(timeout(DISCARD_TIMEOUT_MS))),
      );
      await Promise.all([
        this.live.refresh(),
        tickets.length || this.kitchen.status() ? this.kitchen.refresh() : Promise.resolve(),
      ]);
      await this.load();
      // Una que falló y ya no está en la lista salió o la resolvió otra persona.
      const left =
        this.kitchen.issues().filter(({ id }) => failedTickets.has(id)).length +
        this.jobs().filter(({ id }) => failedJobs.has(id)).length;
      const failed = failedTickets.size + failedJobs.size;
      this.announceDiscarded(tickets.length + jobs.length - failed, failed - left, left);
    } finally {
      this.discarding.set(null);
    }
  }

  private async confirmTwice(tickets: number, jobs: number): Promise<boolean> {
    const what = [
      tickets && (tickets === 1 ? '1 comanda' : `${tickets} comandas`),
      jobs && (jobs === 1 ? '1 impresión' : `${jobs} impresiones`),
    ]
      .filter(Boolean)
      .join(' y ');
    const first = await this.confirm({
      title: 'Descartar todo',
      message:
        tickets + jobs === 1
          ? `Vas a descartar ${what}. No se va a imprimir.`
          : `Vas a descartar ${what}. No se van a imprimir.`,
      confirmText: 'Descartar todo',
    });
    if (!first || !this.live.issuesOpen() || this.destroyed) return false;
    await new Promise((resolve) => setTimeout(resolve, SECOND_CONFIRM_MS));
    if (!this.live.issuesOpen() || this.destroyed) return false;
    return this.confirm({
      title: '¿Seguro?',
      message: `Esto no se puede deshacer: ${what} sin imprimir.`,
      confirmText: 'Sí, descartar todo',
    });
  }

  /** `confirmChoice` también responde al cerrar con la X o Escape; `confirm` se queda esperando. */
  private async confirm(data: ConfirmData): Promise<boolean> {
    const choice = await this.dialog.confirmChoice({
      ...data,
      cancelText: 'Volver',
      confirmVariant: 'danger',
    });
    return choice === 'confirm';
  }

  /** Una que falla no detiene las demás. Devuelve las que fallaron. */
  private async discardEach(
    ids: number[],
    discard: (id: number) => Promise<unknown>,
  ): Promise<Set<number>> {
    const failed = new Set<number>();
    for (let i = 0; i < ids.length; i += DISCARD_AT_ONCE) {
      await Promise.all(
        ids.slice(i, i + DISCARD_AT_ONCE).map((id) => discard(id).catch(() => failed.add(id))),
      );
    }
    return failed;
  }

  private announceDiscarded(done: number, gone: number, left: number): void {
    const message = [
      done && (done === 1 ? 'Se descartó 1.' : `Se descartaron ${done}.`),
      gone &&
        (gone === 1
          ? '1 ya no estaba pendiente.'
          : `${gone} ya no estaban pendientes.`),
      left &&
        (left === 1
          ? '1 quedó sin descartar. Vuelve a intentar.'
          : `${left} quedaron sin descartar. Vuelve a intentar.`),
    ]
      .filter(Boolean)
      .join(' ');
    if (left) this.toast.error(message);
    else this.toast.success(message, undefined, 4000);
  }

  protected async load(): Promise<void> {
    const request = ++this.request;
    const changes = untracked(() => this.live.changes());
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
    if (request === this.request && untracked(() => this.live.issuesOpen())) {
      this.loadedChanges = changes;
      this.loaded.set(true);
    }
  }
}
