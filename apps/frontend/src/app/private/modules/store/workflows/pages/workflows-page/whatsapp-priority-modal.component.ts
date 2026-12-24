import { Component, DestroyRef, effect, inject, model, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { EMPTY, Observable, expand, map, reduce } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
  ToastService,
} from '../../../../../../shared/components/index';
import { PaginatedApiResponse, WorkflowDefinitionRow } from '../../interfaces/workflow.interfaces';
import { DefinitionQuery, WorkflowsApiService } from '../../services/workflows-api.service';
import { toWorkflowError } from '../../utils/workflow-errors.util';

interface PriorityFlow {
  id: number;
  name: string;
}

/**
 * H14 (review r1): flows the owner can order: not archived, listening to
 * WhatsApp and editable by the caller (the save checks every id). Rows from
 * an API that does not say it yet are kept.
 */
export function priorityFlows(rows: readonly WorkflowDefinitionRow[]): PriorityFlow[] {
  return rows
    .filter((d) => d.status !== 'archived' && d.listens_whatsapp !== false && d.can_design !== false)
    .map((d) => ({ id: d.id, name: d.name }));
}

/** Largest page the definitions listing accepts (`@Max(100)` on `limit`). */
export const DEFINITIONS_PAGE_SIZE = 100;
/** Safety stop against a listing that never reports its last page. */
const MAX_DEFINITION_PAGES = 50;

function hasMorePages(page: number, res: PaginatedApiResponse<WorkflowDefinitionRow>): boolean {
  if (page >= MAX_DEFINITION_PAGES || !(res.data?.length)) return false;
  const meta = res.meta;
  if (typeof meta?.hasNextPage === 'boolean') return meta.hasNextPage;
  if (typeof meta?.totalPages === 'number') return page < meta.totalPages;
  return typeof meta?.total === 'number' && page * DEFINITIONS_PAGE_SIZE < meta.total;
}

/**
 * Every definition of the listing, page by page (r2 H12: the order is saved
 * for all WhatsApp flows, so none may be lost after the first page).
 */
export function listAllDefinitions(
  api: WorkflowsApiService,
  query: Omit<DefinitionQuery, 'page' | 'limit'>,
): Observable<WorkflowDefinitionRow[]> {
  const fetch = (page: number) =>
    api
      .listDefinitions({ ...query, limit: DEFINITIONS_PAGE_SIZE, page })
      .pipe(map((res) => ({ page, res })));
  return fetch(1).pipe(
    expand(({ page, res }) => (hasMorePages(page, res) ? fetch(page + 1) : EMPTY)),
    reduce<{ page: number; res: PaginatedApiResponse<WorkflowDefinitionRow> }, WorkflowDefinitionRow[]>(
      (rows, { res }) => [...rows, ...(res.data ?? [])],
      [],
    ),
  );
}

/** Moves one item of a list; out-of-range moves return the list untouched. */
export function moveFlow<T>(list: readonly T[], index: number, delta: -1 | 1): T[] {
  const target = index + delta;
  if (index < 0 || index >= list.length || target < 0 || target >= list.length) return [...list];
  const next = [...list];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

/**
 * QUI-1215 (P4 A): the owner's order of the flows. When several flows match
 * the same WhatsApp message only the first one answers.
 */
@Component({
  selector: 'app-whatsapp-priority-modal',
  standalone: true,
  imports: [ModalComponent, ButtonComponent, IconComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Prioridad de WhatsApp"
      subtitle="Si varios flujos coinciden con el mismo mensaje, responde solo el primero."
      size="md"
    >
      @if (loading()) {
        <p class="text-sm text-text-secondary">Cargando flujos...</p>
      } @else if (loadError()) {
        <p class="text-sm text-error" data-testid="priority-error">{{ loadError() }}</p>
      } @else {
        <ol class="flex flex-col gap-2" data-testid="priority-list">
          @for (flow of flows(); track flow.id; let i = $index; let first = $first; let last = $last) {
            <li class="flex items-center gap-2 rounded-xl border border-border bg-surface p-2" data-testid="priority-item">
              <span class="w-6 text-center text-sm font-bold text-text-secondary">{{ i + 1 }}</span>
              <span class="min-w-0 flex-1 truncate text-sm font-medium text-text-primary">{{ flow.name }}</span>
              <app-button variant="outline" size="xsm" [disabled]="first || saving()" [ariaLabel]="'Subir ' + flow.name" (clicked)="move(i, -1)">
                <app-icon name="chevron-up" [size]="14" slot="icon" />
              </app-button>
              <app-button variant="outline" size="xsm" [disabled]="last || saving()" [ariaLabel]="'Bajar ' + flow.name" (clicked)="move(i, 1)">
                <app-icon name="chevron-down" [size]="14" slot="icon" />
              </app-button>
            </li>
          } @empty {
            <li class="text-sm text-text-secondary" data-testid="priority-empty">
              No hay flujos de WhatsApp que puedas ordenar.
            </li>
          }
        </ol>
      }
      <div slot="footer" class="flex w-full justify-end gap-2">
        <app-button variant="outline" (clicked)="isOpen.set(false)">Cancelar</app-button>
        <app-button
          variant="primary"
          [disabled]="loading() || !!loadError() || flows().length < 2 || saving()"
          [loading]="saving()"
          (clicked)="save()"
        >Guardar orden</app-button>
      </div>
    </app-modal>
  `,
})
export class WhatsappPriorityModalComponent {
  private readonly api = inject(WorkflowsApiService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model<boolean>(false);
  readonly saved = output<void>();

  readonly flows = signal<PriorityFlow[]>([]);
  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly loadError = signal<string | null>(null);

  constructor() {
    // Fresh order every time the modal opens.
    effect(() => {
      if (this.isOpen()) this.load();
    });
  }

  move(index: number, delta: -1 | 1): void {
    this.flows.update((list) => moveFlow(list, index, delta));
  }

  save(): void {
    const ids = this.flows().map((f) => f.id);
    if (ids.length < 2 || this.saving()) return;
    this.saving.set(true);
    this.api
      .setDefinitionsPriority(ids)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.saving.set(false);
          this.toast.success('Prioridad de WhatsApp guardada');
          this.saved.emit();
          this.isOpen.set(false);
        },
        error: (error) => {
          this.saving.set(false);
          this.toast.error(toWorkflowError(error).message);
        },
      });
  }

  private load(): void {
    this.loading.set(true);
    this.loadError.set(null);
    listAllDefinitions(this.api, { sort: 'priority' })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => {
          this.flows.set(priorityFlows(rows));
          this.loading.set(false);
        },
        error: (error) => {
          this.loading.set(false);
          this.loadError.set(toWorkflowError(error).message);
        },
      });
  }
}
