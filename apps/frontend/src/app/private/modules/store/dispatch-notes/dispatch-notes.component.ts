import { Component, DestroyRef, ViewChild, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { DispatchNotesService } from './services/dispatch-notes.service';
import { DispatchNotePrintService } from './services/dispatch-note-print.service';
import { DispatchNoteListComponent } from './components/dispatch-note-list/dispatch-note-list.component';
import { DispatchNoteStatsComponent } from './components/dispatch-note-stats/dispatch-note-stats.component';
import { DispatchNoteWizardComponent } from './components/wizard/dispatch-note-wizard.component';
import {
  DispatchNote,
  DispatchNoteStats,
} from './interfaces/dispatch-note.interface';
import {
  DOCUMENT_LINES_COPY,
  clearDocumentLinesHandoff,
  readDocumentLinesHandoff,
} from '../settings/imports/services/document-lines.api';

/** The hint stays long enough to be read (the default `info` lasts 1,5 s). */
const IMPORT_HINT_DURATION_MS = 6000;

@Component({
  selector: 'app-dispatch-notes',
  standalone: true,
  imports: [
    DispatchNoteListComponent,
    DispatchNoteStatsComponent,
    DispatchNoteWizardComponent,
  ],
  template: `
    <div class="w-full">
      <!-- Stats: Sticky on mobile, static on desktop -->
      <div
        class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent"
      >
        <app-dispatch-note-stats
          [stats]="stats()"
          [loading]="stats_loading()"
        ></app-dispatch-note-stats>
      </div>

      <!-- List Component -->
      <app-dispatch-note-list
        (viewDetail)="onViewDetail($event)"
        (create)="openCreateModal()"
        (refresh)="refreshData()"
      ></app-dispatch-note-list>

      <!-- Create Wizard -->
      <app-dispatch-note-wizard
        [isOpen]="is_modal_open()"
        (isOpenChange)="onWizardOpenChange($event)"
        (created)="onDispatchNoteCreated()"
      ></app-dispatch-note-wizard>
    </div>
  `,
})
export class DispatchNotesComponent {
  private dispatchNotesService = inject(DispatchNotesService);
  private printService = inject(DispatchNotePrintService);
  private router = inject(Router);
  private route = inject(ActivatedRoute);
  private toastService = inject(ToastService);
  private destroyRef = inject(DestroyRef);

  @ViewChild(DispatchNoteListComponent) dispatch_note_list!: DispatchNoteListComponent;

  stats = signal<DispatchNoteStats>({
    total: 0, draft: 0, confirmed: 0, delivered: 0, received: 0, invoiced: 0, voided: 0,
  });
  stats_loading = signal(false);
  is_modal_open = signal(false);

  constructor() {
    this.loadStats();

    // u5-20 — «Llevar a la remisión» del Importador llega con
    // `?import_run&table`: se abre el asistente y su paso «Ítems y bodega»
    // carga las líneas. Sin los parámetros, la lista es la de hoy (D4).
    this.route.queryParams
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        if (!readDocumentLinesHandoff(params) || this.is_modal_open()) return;
        this.is_modal_open.set(true);
        this.toastService.info(DOCUMENT_LINES_COPY.dispatchHint, undefined, IMPORT_HINT_DURATION_MS);
      });
  }

  loadStats(): void {
    this.stats_loading.set(true);
    this.dispatchNotesService.getStats()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (s) => {
          this.stats.set(s);
          this.stats_loading.set(false);
        },
        error: () => {
          this.toastService.error('Error al cargar estadísticas');
          this.stats_loading.set(false);
        },
      });
  }

  onViewDetail(dispatch_note: DispatchNote): void {
    this.router.navigate(['/admin/orders/dispatch-notes', dispatch_note.id]);
  }

  openCreateModal(): void {
    this.is_modal_open.set(true);
  }

  /**
   * u5-20 — cerrar el asistente sin crear deja `?import_run&table`: la
   * importación ya quedó entregada al paso «Ítems y bodega», así que
   * «Nueva remisión» las vuelve a traer (el servidor relee una importación
   * entregada) en vez de perderlas. Salir de la lista las suelta.
   */
  onWizardOpenChange(isOpen: boolean): void {
    this.is_modal_open.set(isOpen);
  }

  onDispatchNoteCreated(): void {
    this.releaseImportHandoff();
    this.refreshData();
  }

  /**
   * u5-20 — la remisión ya se creó con las líneas: sin `?import_run`,
   * «Crear otra» o una nueva apertura empiezan como hoy y una recarga no las
   * vuelve a traer.
   */
  private releaseImportHandoff(): void {
    if (!readDocumentLinesHandoff(this.route.snapshot.queryParams)) return;
    void clearDocumentLinesHandoff(this.router, this.route);
  }

  refreshData(): void {
    this.dispatchNotesService.invalidateCache();
    this.loadStats();
    this.dispatch_note_list?.loadDispatchNotes();
  }
}
