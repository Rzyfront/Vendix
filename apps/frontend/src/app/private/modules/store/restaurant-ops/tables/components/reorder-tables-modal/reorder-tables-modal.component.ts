import {
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { CdkScrollable } from '@angular/cdk/scrolling';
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

/** Valor del selector para «Todas las zonas». */
export const ALL_ZONES = -1;

const sameOrder = (tables: Array<{ id: number }>, ids: number[]): boolean =>
  tables.every((table, i) => table.id === ids[i]);

/**
 * QUI-1386 — «Reordenar mesas»: se arrastran a su lugar, se mueven con las
 * flechas o se ordenan por número. Abre con todas las zonas y se puede elegir
 * una; cada zona es su propia lista, así una mesa nunca pasa a otra. Nada
 * cambia hasta «Guardar»; el orden es del servidor y vale para todo el equipo.
 */
@Component({
  selector: 'app-reorder-tables-modal',
  standalone: true,
  imports: [
    FormsModule,
    CdkDrag,
    CdkDragHandle,
    CdkDropList,
    CdkScrollable,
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
  readonly zoneIndex = signal(ALL_ZONES);
  private readonly list = viewChild<ElementRef<HTMLElement>>('list');

  /** Zonas en pantalla: todas o solo la elegida. */
  readonly visible = computed<ZoneDraft[]>(() => {
    const index = this.zoneIndex();
    return this.drafts().filter((_, i) => index === ALL_ZONES || i === index);
  });
  /** Con una sola zona en pantalla no hacen falta títulos. */
  readonly grouped = computed(() => this.visible().length > 1);
  readonly zoneOptions = computed<SelectorOption[]>(() => [
    { value: ALL_ZONES, label: 'Todas las zonas' },
    ...this.drafts().map((draft, i) => ({
      value: i,
      label: this.zoneName(draft.zone),
    })),
  ]);
  readonly isByNumber = computed(() =>
    this.visible().every((draft) => sameOrder(draft.tables, draft.by_number)),
  );
  private readonly changed = computed(() =>
    this.drafts().filter((draft) => !sameOrder(draft.tables, draft.savedIds)),
  );
  readonly hasChanges = computed(() => this.changed().length > 0);

  constructor() {
    effect(() => {
      if (this.isOpen()) untracked(() => this.load());
    });
  }

  zoneName(zone: string | null): string {
    return zone ?? 'Sin zona';
  }

  /** Con varias zonas en pantalla puede haber dos mesas con el mismo nombre. */
  moveLabel(action: 'Subir' | 'Bajar', name: string, zone: string | null): string {
    return this.grouped()
      ? `${action} ${name}, ${this.zoneName(zone)}`
      : `${action} ${name}`;
  }

  selectZone(index: number | string | null): void {
    this.zoneIndex.set(Number(index ?? ALL_ZONES));
    const list = this.list()?.nativeElement;
    if (list) list.scrollTop = 0;
  }

  drop(zone: string | null, event: CdkDragDrop<unknown>): void {
    this.move(zone, event.previousIndex, event.currentIndex);
  }

  move(zone: string | null, fromIndex: number, toIndex: number): void {
    if (this.saving()) return;
    this.drafts.update((drafts) =>
      drafts.map((draft) => {
        if (draft.zone !== zone) return draft;
        const tables = [...draft.tables];
        moveItemInArray(tables, fromIndex, toIndex);
        return { ...draft, tables };
      }),
    );
  }

  sortByNumber(): void {
    const visible = new Set(this.visible());
    this.drafts.update((drafts) =>
      drafts.map((draft) => {
        if (!visible.has(draft)) return draft;
        const rank = new Map(draft.by_number.map((id, i) => [id, i]));
        const tables = [...draft.tables].sort(
          (a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0),
        );
        return { ...draft, tables };
      }),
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
              savedZones.push(this.zoneName(draft.zone));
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

  private load(): void {
    this.drafts.set([]);
    this.zoneIndex.set(ALL_ZONES);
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
