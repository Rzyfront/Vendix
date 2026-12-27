import {
  ChangeDetectionStrategy,
  Component,
  booleanAttribute,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
} from '@angular/core';
import { LiveAnnouncer } from '@angular/cdk/a11y';
import { CdkDrag, type CdkDragDrop, CdkDropList } from '@angular/cdk/drag-drop';

import { IconComponent } from '../icon/icon.component';
import { InputsearchComponent } from '../inputsearch/inputsearch.component';
import { ModuleCardComponent, type ModuleCardMove } from '../module-card/module-card.component';
import { ToggleComponent } from '../toggle/toggle.component';
import {
  type PanelCard,
  type PanelCardMove,
  type PanelCardToggle,
  panelCardCount,
  searchPanelCards,
} from './panel-cards.model';

/**
 * The cards of a panel (QUI-1392): search, open, switch and sort. It keeps no
 * order and no switch: it says what the person did and paints what comes back.
 * `app-panel-ui-modules-editor` feeds it from `panel_ui`; «Mi panel», from the
 * person's own menu.
 */
@Component({
  selector: 'app-panel-cards',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CdkDrag, CdkDropList, IconComponent, InputsearchComponent, ModuleCardComponent, ToggleComponent],
  templateUrl: './panel-cards.component.html',
  styleUrl: './panel-cards.component.scss',
})
export class PanelCardsComponent {
  private readonly announcer = inject(LiveAnnouncer);

  readonly cards = input.required<readonly PanelCard[]>();
  /** Shows the grips. Without an order to save there is none. */
  readonly sortable = input(false, { transform: booleanAttribute });
  readonly searchable = input(true, { transform: booleanAttribute });
  readonly searchPlaceholder = input('Buscar módulo o submódulo');
  /** «Así se verá el menú», at the side when there is room. */
  readonly preview = input(false, { transform: booleanAttribute });

  readonly toggled = output<PanelCardToggle>();
  readonly moved = output<PanelCardMove>();

  protected readonly query = signal('');
  protected readonly matches = computed(() => searchPanelCards(this.cards(), this.query()));
  /** Positions of a filtered list are not the ones of the menu. */
  protected readonly canSort = computed(() => this.sortable() && !this.query().trim());

  private readonly opened = signal<ReadonlySet<string>>(new Set());
  /** What a search opens is forgotten with it. */
  private readonly openedBySearch = linkedSignal<ReadonlySet<string>>(
    () => {
      const query = this.query();
      return new Set(
        searchPanelCards(this.cards(), query).flatMap(({ card, open }) => (open ? [card.key] : [])),
      );
    },
  );
  protected readonly openKeys = computed(() =>
    this.query().trim() ? this.openedBySearch() : this.opened(),
  );
  /** Submodules showing their inner sections: `module/submodule`. */
  private readonly openedSections = signal<ReadonlySet<string>>(new Set());

  protected readonly menu = computed(() => this.cards().filter((card) => card.on));
  protected readonly lastMoved = signal<string | null>(null);

  protected readonly count = panelCardCount;

  protected setOpen(key: string, open: boolean): void {
    const target = this.query().trim() ? this.openedBySearch : this.opened;
    target.update((keys) => withKey(keys, key, open));
  }

  protected sectionsOpen(module: PanelCard, child: PanelCard): boolean {
    return this.openedSections().has(`${module.key}/${child.key}`);
  }

  protected toggleSections(module: PanelCard, child: PanelCard): void {
    this.openedSections.update((keys) =>
      withKey(keys, `${module.key}/${child.key}`, !this.sectionsOpen(module, child)),
    );
  }

  protected toggle(on: boolean, ...path: string[]): void {
    this.toggled.emit({ path, on });
  }

  protected drop(event: CdkDragDrop<unknown>, siblings: readonly PanelCard[], module: PanelCard | null): void {
    this.moveTo(siblings, event.previousIndex, event.currentIndex, module);
  }

  protected step(
    move: ModuleCardMove,
    siblings: readonly PanelCard[],
    from: number,
    module: PanelCard | null,
  ): void {
    const to = { up: from - 1, down: from + 1, first: 0, last: siblings.length - 1 }[move];
    this.moveTo(siblings, from, to, module);
  }

  private moveTo(siblings: readonly PanelCard[], from: number, to: number, module: PanelCard | null): void {
    const card = siblings[from];
    if (!card || !this.canSort()) return;
    const index = Math.max(0, Math.min(to, siblings.length - 1));
    // At the edge there is nowhere to go, but whoever cannot see it must know.
    void this.announcer.announce(`${card.label}, posición ${index + 1} de ${siblings.length}`);
    if (index === from) return;
    this.lastMoved.set(module?.key ?? card.key);
    this.moved.emit({ module: module?.key ?? null, key: card.key, index });
  }
}

function withKey(keys: ReadonlySet<string>, key: string, present: boolean): ReadonlySet<string> {
  const next = new Set(keys);
  if (present) next.add(key);
  else next.delete(key);
  return next;
}
