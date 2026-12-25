import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, inject, input, model, signal } from '@angular/core';

import { DialogService } from '../dialog/dialog.service';
import { IconComponent } from '../icon/icon.component';
import { InputsearchComponent } from '../inputsearch/inputsearch.component';
import { RolePermissionCardComponent } from './role-permission-card.component';
import {
  type PermissionCard,
  type PermissionFilter,
  type PermissionLevel,
  type PermissionRow,
  type PermissionThemeGroup,
  type RolePermissionItem,
  applyShortcut,
  buildPermissionCards,
  countOn,
  filterThemes,
  leftOutOfView,
  levelOf,
  searchTerms,
} from './role-permissions.logic';

interface CardView {
  readonly card: PermissionCard;
  readonly themes: readonly PermissionThemeGroup[];
  readonly on: number;
  readonly level: PermissionLevel;
  /** Without «Solo ver» when it would be the same as «Todo». */
  readonly levels: typeof LEVELS;
  /** What «Solo ver» leaves off although it sounds like a read. */
  readonly leftOut: string;
  readonly expanded: boolean;
}

const LEVELS: ReadonlyArray<{ value: PermissionLevel; label: string }> = [
  { value: 'none', label: 'Nada' },
  { value: 'view', label: 'Solo ver' },
  { value: 'all', label: 'Todo' },
  { value: 'custom', label: 'A medida' },
];

const FILTERS: ReadonlyArray<{ value: PermissionFilter; label: string }> = [
  { value: 'all', label: 'Todos' },
  { value: 'on', label: 'Encendidos' },
  { value: 'sensitive', label: 'Delicados' },
];

/**
 * QUI-1393 · Permissions of a role by module: search, filters, collapsed cards
 * and shortcuts. It only edits `selected`; loading and saving belong to the
 * screen. Ids it does not receive in `permissions` are never touched.
 */
@Component({
  selector: 'app-role-permissions-editor',
  standalone: true,
  imports: [NgTemplateOutlet, IconComponent, InputsearchComponent, RolePermissionCardComponent],
  templateUrl: './role-permissions-editor.component.html',
  styleUrl: './role-permissions-editor.component.scss',
})
export class RolePermissionsEditorComponent {
  private readonly dialog = inject(DialogService);

  readonly permissions = input.required<readonly RolePermissionItem[]>();
  readonly selected = model.required<ReadonlySet<number>>();
  readonly disabled = input(false);
  /** People with the role; `null` hides the count. */
  readonly people = input<number | null>(null);

  protected readonly filters = FILTERS;

  protected readonly query = signal('');
  protected readonly filter = signal<PermissionFilter>('all');
  /** What was on when «Encendidos» was chosen: a row switched off there stays. */
  private readonly onAtFilter = signal<ReadonlySet<number>>(new Set());
  private readonly opened = signal<ReadonlySet<string>>(new Set());
  /** Cards closed by hand during a search, which opens all it finds. */
  private readonly closedInSearch = signal<ReadonlySet<string>>(new Set());

  private readonly cards = computed(() => buildPermissionCards(this.permissions()));
  private readonly terms = computed(() => searchTerms(this.query()));

  protected readonly cardViews = computed<CardView[]>(() => {
    const terms = this.terms();
    const filter = this.filter();
    const selected = this.selected();
    const onAtFilter = this.onAtFilter();
    const matches = (row: PermissionRow): boolean =>
      filter === 'all' ||
      (filter === 'sensitive' ? row.sensitive : selected.has(row.id) || onAtFilter.has(row.id));

    return this.cards().flatMap((card) => {
      const themes = filterThemes(card, terms, matches);
      if (!themes.length) return [];
      return {
        card,
        themes,
        on: countOn(card.rows, selected),
        level: levelOf(card.rows, selected),
        levels: card.rows.every(({ viewOnly }) => viewOnly)
          ? LEVELS.filter(({ value }) => value !== 'view')
          : LEVELS,
        leftOut: leftOutOfView(card.rows)
          .map(({ label }) => label)
          .join(' · '),
        expanded: terms.length
          ? !this.closedInSearch().has(card.key)
          : this.opened().has(card.key),
      };
    });
  });

  protected readonly peopleLabel = computed(() => {
    const people = this.people();
    if (people === null) return '';
    return people === 1 ? '1 persona' : `${people} personas`;
  });

  protected levelLabel(level: PermissionLevel): string {
    return LEVELS.find(({ value }) => value === level)?.label ?? '';
  }

  protected search(query: string): void {
    this.closedInSearch.set(new Set());
    this.query.set(query);
  }

  protected chooseFilter(filter: PermissionFilter): void {
    this.onAtFilter.set(new Set(filter === 'on' ? this.selected() : []));
    this.filter.set(filter);
  }

  protected setExpanded(key: string, expanded: boolean): void {
    const searching = this.terms().length > 0;
    const target = searching ? this.closedInSearch : this.opened;
    target.update((keys) => {
      const next = new Set(keys);
      if (expanded === searching) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  protected canChoose(card: PermissionCard, level: PermissionLevel): boolean {
    if (this.disabled()) return false;
    if (level === 'custom') return true;
    return card.rows.some((row) => !row.locked && (level !== 'view' || row.viewOnly));
  }

  protected async chooseLevel(view: CardView, level: PermissionLevel): Promise<void> {
    if (this.disabled()) return;
    const { card } = view;
    if (level === 'custom') {
      this.setExpanded(card.key, true);
      return;
    }
    if (level === view.level) return;
    if (view.level === 'custom') {
      const lost =
        level === 'view'
          ? leftOutOfView(card.rows).filter(
              ({ id, locked }) => !locked && this.selected().has(id),
            )
          : [];
      const confirmed = await this.dialog.confirm({
        title: `¿Cambiar a «${this.levelLabel(level)}»?`,
        message: `Se pierden los permisos que ajustaste a mano en ${card.label}.${
          lost.length ? ` También se apaga: ${lost.map(({ label }) => label).join(' · ')}.` : ''
        }`,
        confirmText: 'Cambiar',
        cancelText: 'Cancelar',
      });
      if (!confirmed || this.disabled()) return;
    }
    this.selected.update((selected) => applyShortcut(card.rows, level, selected));
  }

  protected toggleRow(row: PermissionRow): void {
    if (this.disabled() || row.locked) return;
    this.selected.update((selected) => {
      const next = new Set(selected);
      if (!next.delete(row.id)) next.add(row.id);
      return next;
    });
  }
}
