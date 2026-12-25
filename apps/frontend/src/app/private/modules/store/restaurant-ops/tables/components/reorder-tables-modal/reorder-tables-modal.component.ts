import {
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import {
  CdkDrag,
  CdkDragDrop,
  CdkDragHandle,
  CdkDropList,
  moveItemInArray,
} from '@angular/cdk/drag-drop';
import { concatMap, from, tap, toArray } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
  SelectorComponent,
  SelectorOption,
  SpinnerComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import { TableZoneOrder } from '../../interfaces';
import { TablesService } from '../../services/tables.service';

interface ZoneDraft extends TableZoneOrder {
  /** Ids como están guardados, para saber si la zona cambió. */
  savedIds: number[];
}

const sameOrder = (tables: Array<{ id: number }>, ids: number[]): boolean =>
  tables.every((table, i) => table.id === ids[i]);

/**
 * QUI-1386 — «Reordenar mesas»: por zona, se arrastran a su lugar, se mueven
 * con las flechas o se ordenan por número. Nada cambia hasta «Guardar»; el
 * orden es del servidor y vale para todo el equipo.
 */
@Component({
  selector: 'app-reorder-tables-modal',
  standalone: true,
  imports: [
    FormsModule,
    CdkDrag,
    CdkDragHandle,
    CdkDropList,
    ButtonComponent,
    IconComponent,
    ModalComponent,
    SelectorComponent,
    SpinnerComponent,
  ],
  templateUrl: './reorder-tables-modal.component.html',
})
export class ReorderTablesModalComponent {
  private readonly tablesService = inject(TablesService);
  private readonly toastService = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = input(false);
  readonly isOpenChange = output<boolean>();
  readonly saved = output<void>();

  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly drafts = signal<ZoneDraft[]>([]);
  readonly zoneIndex = signal(0);

  readonly current = computed<ZoneDraft | null>(
    () => this.drafts()[this.zoneIndex()] ?? null,
  );
  readonly zoneOptions = computed<SelectorOption[]>(() =>
    this.drafts().map((draft, i) => ({
      value: i,
      label: draft.zone ?? 'Sin zona',
    })),
  );
  readonly isByNumber = computed(() => {
    const draft = this.current();
    return !draft || sameOrder(draft.tables, draft.by_number);
  });
  private readonly changed = computed(() =>
    this.drafts().filter((draft) => !sameOrder(draft.tables, draft.savedIds)),
  );
  readonly hasChanges = computed(() => this.changed().length > 0);

  constructor() {
    effect(() => {
      if (this.isOpen()) untracked(() => this.load());
    });
  }

  selectZone(index: number | string | null): void {
    this.zoneIndex.set(Number(index ?? 0));
  }

  drop(event: CdkDragDrop<unknown>): void {
    this.move(event.previousIndex, event.currentIndex);
  }

  move(fromIndex: number, toIndex: number): void {
    if (this.saving()) return;
    this.setTables((tables) => {
      const next = [...tables];
      moveItemInArray(next, fromIndex, toIndex);
      return next;
    });
  }

  sortByNumber(): void {
    const rank = new Map(this.current()?.by_number.map((id, i) => [id, i]));
    this.setTables((tables) =>
      [...tables].sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0)),
    );
  }

  close(): void {
    this.isOpenChange.emit(false);
  }

  save(): void {
    if (this.saving() || !this.hasChanges()) return;
    this.saving.set(true);
    const savedZones: string[] = [];
    from(this.changed())
      .pipe(
        concatMap((draft) => {
          const ids = draft.tables.map((table) => table.id);
          return this.tablesService.saveOrder(draft.zone, ids).pipe(
            tap(() => {
              savedZones.push(draft.zone ?? 'Sin zona');
              this.markSaved(draft.zone, ids);
            }),
          );
        }),
        toArray(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: () => {
          this.saving.set(false);
          this.toastService.success('Orden de las mesas guardado');
          this.saved.emit();
          this.close();
        },
        error: (err: unknown) => {
          this.saving.set(false);
          const reason =
            typeof err === 'string' ? err : 'No se pudo guardar el orden de las mesas';
          if (savedZones.length === 0) {
            this.toastService.error(reason);
            return;
          }
          // Cada zona se guarda aparte: lo ya guardado vale para todo el equipo.
          this.toastService.error(
            `${reason.replace(/\.$/, '')}. Sí se guardó: ${savedZones.join(', ')}.`,
          );
          this.saved.emit();
        },
      });
  }

  private markSaved(zone: string | null, savedIds: number[]): void {
    this.drafts.update((drafts) =>
      drafts.map((draft) =>
        draft.zone === zone ? { ...draft, savedIds } : draft,
      ),
    );
  }

  private setTables(
    change: (tables: ZoneDraft['tables']) => ZoneDraft['tables'],
  ): void {
    const index = this.zoneIndex();
    this.drafts.update((drafts) =>
      drafts.map((draft, i) =>
        i === index ? { ...draft, tables: change(draft.tables) } : draft,
      ),
    );
  }

  private load(): void {
    this.drafts.set([]);
    this.zoneIndex.set(0);
    this.loading.set(true);
    this.tablesService
      .getOrder()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (zones) => {
          this.drafts.set(
            zones.map((zone) => ({
              ...zone,
              savedIds: zone.tables.map((table) => table.id),
            })),
          );
          this.loading.set(false);
        },
        error: (err: unknown) => {
          this.loading.set(false);
          this.toastService.error(
            typeof err === 'string' ? err : 'No se pudieron cargar las mesas',
          );
          this.close();
        },
      });
  }
}
