import { Component, computed, inject, output, signal } from '@angular/core';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { PlanPaywallService } from '../../../../../../../core/services/plan-paywall.service';
import { PLAN_FEATURE_SWITCH, type PlanFeature } from '../../../../../../../shared/constants/plan-modules';
import { IconComponent, InputsearchComponent } from '../../../../../../../shared/components/index';
import { WorkflowAiPlanService } from '../../../services/workflow-ai-plan.service';
import { EDITOR_PANEL_STYLES, isWideScreen, readPanelPref, writePanelPref } from '../../editor-panels';
import { PALETTE_DRAG_TYPE, STAGE_TONE } from '../canvas/canvas.utils';
import {
  LIBRARY_FAVORITES_KEY,
  LIBRARY_RECENT_KEY,
  LibraryItem,
  LibraryItemState,
  buildLibrarySections,
  libraryItemState,
  permissionLabel,
} from './node-library.utils';
import { WorkflowNodeLibraryService } from './workflow-node-library.service';
import { WorkflowEditorStore } from '../../workflow-editor.store';
import { existingTriggerKey, triggerBlockedReason } from './trigger-library.utils';

interface LibraryRow {
  item: LibraryItem;
  state: LibraryItemState;
  favorite: boolean;
  /** QUI-1252: a trigger the flow already has (a click selects it instead of adding another). */
  inFlow: boolean;
  /** QUI-1252: first row of its area inside the category: the sub-header to show above it. */
  groupHeader: string | null;
}

interface LibrarySectionView {
  key: string;
  label: string;
  icon: string;
  note?: string;
  count: number;
  expanded: boolean;
  rows: LibraryRow[];
}

/**
 * QUI-1225 · Side library of nodes (like n8n): collapsible categories, search
 * by name or description, recents and favorites. Each node shows its icon,
 * short description and required permission; the ones the user or the plan
 * lacks show disabled with the reason. Drag an item onto the canvas or click
 * it to insert it after the selected node (the canvas does the insertion).
 */
@Component({
  selector: 'app-workflow-node-library',
  standalone: true,
  imports: [IconComponent, InputsearchComponent],
  styles: EDITOR_PANEL_STYLES,
  host: { '[class]': "collapsed() ? 'block lg:shrink-0' : 'block lg:w-72 lg:shrink-0'" },
  template: `
    @if (collapsed()) {
      <button
        type="button"
        class="panel-rail"
        aria-label="Mostrar biblioteca de nodos"
        title="Mostrar biblioteca de nodos"
        data-testid="node-library-rail"
        (click)="toggleCollapsed()"
      >
        <app-icon name="panel-left-open" [size]="16" />
        <span class="panel-rail-label">Biblioteca</span>
      </button>
    }
    <aside class="flex flex-col gap-2" [class]="collapsed() ? 'lg:hidden' : ''" aria-label="Biblioteca de nodos" data-testid="node-library">
      <div class="hidden items-center justify-between gap-2 lg:flex">
        <span class="flex items-center gap-2 text-sm font-semibold text-text-primary">
          <app-icon name="layout-grid" [size]="16" />
          Biblioteca de nodos
        </span>
        <button
          type="button"
          class="panel-toggle"
          aria-label="Contraer biblioteca de nodos"
          title="Contraer biblioteca de nodos"
          data-testid="node-library-collapse"
          (click)="toggleCollapsed()"
        >
          <app-icon name="panel-left-close" [size]="16" />
        </button>
      </div>
      <button
        type="button"
        class="flex h-10 items-center justify-between gap-2 rounded-xl border border-border bg-surface px-3 text-sm font-semibold text-text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 lg:hidden"
        [attr.aria-expanded]="open()"
        aria-controls="node-library-panel"
        data-testid="node-library-toggle"
        (click)="open.set(!open())"
      >
        <span class="flex items-center gap-2">
          <app-icon name="layout-grid" [size]="16" />
          Biblioteca de nodos
        </span>
        <app-icon [name]="open() ? 'chevron-down' : 'chevron-right'" [size]="16" />
      </button>

      <div
        id="node-library-panel"
        class="flex-col gap-2 lg:flex"
        [class.flex]="open()"
        [class.hidden]="!open()"
        data-testid="node-library-panel"
      >
        <app-inputsearch
          placeholder="Buscar nodo por nombre o descripción"
          ariaLabel="Buscar nodo"
          size="sm"
          [debounceTime]="150"
          (searchChange)="setQuery($event)"
        />
        <p class="text-xs text-text-secondary">Arrastra un nodo al lienzo, o haz clic para insertarlo después del nodo seleccionado.</p>

        <div class="flex max-h-[60vh] flex-col gap-1 overflow-y-auto pr-1 lg:max-h-[70vh]" data-testid="node-library-list">
          @for (section of sections(); track section.key) {
            <section class="flex flex-col" [attr.data-testid]="'library-section-' + section.key">
              <button
                type="button"
                class="flex h-9 items-center gap-2 rounded-lg px-1 text-left text-xs font-semibold uppercase tracking-wide text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                [attr.aria-expanded]="section.expanded"
                [attr.data-testid]="'library-category-' + section.key"
                (click)="toggleSection(section.key)"
              >
                <app-icon [name]="section.expanded ? 'chevron-down' : 'chevron-right'" [size]="14" />
                <app-icon [name]="section.icon" [size]="14" [attr.data-testid]="'library-category-icon-' + section.key" />
                <span class="min-w-0 flex-1 truncate">{{ section.label }}</span>
                <span class="text-[11px] font-medium normal-case">{{ section.count }}</span>
              </button>
              @if (section.expanded) {
                @if (section.note; as note) {
                  <p class="px-1 pb-2 text-xs text-text-secondary" data-testid="library-note">{{ note }}</p>
                }
                <ul class="flex flex-col gap-0.5">
                  @for (row of section.rows; track row.item.id) {
                    @if (row.groupHeader; as header) {
                      <li
                        class="px-2 pb-0.5 pt-2 text-[11px] font-semibold text-text-secondary"
                        role="presentation"
                        [attr.data-testid]="'library-group-' + header"
                      >{{ header }}</li>
                    }
                    <li class="flex items-start gap-1" [attr.data-testid]="'library-item-' + row.item.id">
                      <button
                        type="button"
                        class="flex min-w-0 flex-1 items-start gap-2 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                        [class.opacity-50]="row.state.disabled || row.state.locked"
                        [class.cursor-not-allowed]="row.state.disabled"
                        [disabled]="row.state.disabled"
                        [attr.aria-disabled]="row.state.disabled || row.state.locked || null"
                        [attr.draggable]="row.state.disabled || row.state.locked ? 'false' : 'true'"
                        [attr.aria-label]="(row.inFlow ? 'Ver ' : 'Insertar ') + row.item.label + '. ' + row.item.description"
                        [attr.data-testid]="'library-pick-' + row.item.id"
                        (click)="pick(row)"
                        (dragstart)="onDragStart($event, row)"
                      >
                        <span class="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg" [class]="tone(row.item)">
                          <app-icon [name]="row.item.icon" [size]="14" />
                        </span>
                        <span class="flex min-w-0 flex-col">
                          <span class="truncate text-sm font-medium text-text-primary">{{ row.item.label }}</span>
                          <span class="truncate text-xs text-text-secondary" [title]="row.item.description">{{ row.item.description }}</span>
                          @if (row.inFlow) {
                            <span class="flex items-center gap-1 text-[11px] font-medium text-primary" data-testid="library-in-flow">
                              <app-icon name="check" [size]="11" />
                              En el flujo
                            </span>
                          }
                          @if (row.item.permission; as permission) {
                            <span class="truncate text-[11px] text-text-secondary" [title]="permission" data-testid="library-permission">
                              Permiso: {{ permissionLabel(permission) }}
                            </span>
                          }
                          @if (row.state.reason; as reason) {
                            <span class="text-[11px] text-warning" [title]="row.item.permission ?? ''" data-testid="library-reason">{{ reason }}</span>
                          }
                        </span>
                      </button>
                      <button
                        type="button"
                        class="mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                        [class.text-warning]="row.favorite"
                        [attr.aria-pressed]="row.favorite"
                        [attr.aria-label]="(row.favorite ? 'Quitar de favoritos: ' : 'Agregar a favoritos: ') + row.item.label"
                        [attr.data-testid]="'library-star-' + row.item.id"
                        (click)="toggleFavorite(row.item.id)"
                      >
                        <app-icon name="star" [size]="14" />
                      </button>
                    </li>
                  }
                </ul>
              }
            </section>
          } @empty {
            <p class="px-1 py-3 text-sm text-text-secondary" data-testid="library-empty">
              Ningún nodo coincide con «{{ query() }}».
            </p>
          }
        </div>
      </div>
    </aside>
  `,
})
export class WorkflowNodeLibraryComponent {
  private readonly auth = inject(AuthFacade);
  private readonly aiPlan = inject(WorkflowAiPlanService);
  private readonly paywall = inject(PlanPaywallService);
  private readonly library = inject(WorkflowNodeLibraryService);
  /** QUI-1252: the flow being edited (absent when the library renders alone, e.g. in its own spec). */
  private readonly editor = inject(WorkflowEditorStore, { optional: true });

  /** The designer picked an item (click). The canvas inserts it after the selected node. */
  readonly picked = output<LibraryItem>();

  readonly query = signal('');
  /** Mobile: the panel opens above the canvas. */
  readonly open = signal(false);
  /**
   * Desktop (lg+): the library folds to a rail like the other editor panels.
   * Below 2xl it starts folded so the canvas keeps its room next to Propiedades.
   */
  readonly collapsed = signal(readPanelPref('library', !isWideScreen()));
  readonly permissionLabel = permissionLabel;
  /**
   * Categories start collapsed except the ones the designer reaches most.
   * QUI-1252: «Disparadores» starts open, so what starts the flow is in sight.
   */
  private readonly expanded = signal<ReadonlySet<string>>(
    new Set([LIBRARY_FAVORITES_KEY, LIBRARY_RECENT_KEY, 'triggers', 'steps']),
  );

  private readonly searching = computed(() => this.query().trim().length > 0);

  readonly sections = computed<LibrarySectionView[]>(() => {
    const prefs = this.library.prefs();
    const favorites = new Set(prefs.favorites);
    const searching = this.searching();
    const expanded = this.expanded();
    const access = {
      hasPermission: (permission: string) => this.auth.isOwner() || this.auth.hasPermission(permission),
      aiNodesEnabled: this.aiPlan.aiNodesEnabled(),
      planLocked: (feature: string) =>
        feature in PLAN_FEATURE_SWITCH && this.paywall.featureLock(feature as PlanFeature) !== null,
    };
    const triggers = this.editor?.draft()?.triggers;
    return buildLibrarySections(this.library.library, this.query(), prefs).map((section) => ({
      key: section.key,
      label: section.label,
      icon: section.icon,
      note: section.note,
      count: section.items.length,
      // While searching every section with matches is open.
      expanded: searching || expanded.has(section.key),
      rows: section.items.map((item, index) => {
        const previous = section.items[index - 1];
        const isTrigger = item.source === 'trigger';
        const blocked = isTrigger ? triggerBlockedReason(triggers, item.ref) : null;
        return {
          item,
          state: blocked ? { disabled: true, locked: false, reason: blocked } : libraryItemState(item, access),
          favorite: favorites.has(item.id),
          inFlow: isTrigger && existingTriggerKey(triggers, item.ref) !== null,
          // Favorites and recents mix categories: no sub-headers there.
          groupHeader: !section.virtual && item.group && item.group !== previous?.group ? (item.group ?? null) : null,
        };
      }),
    }));
  });

  toggleCollapsed(): void {
    this.collapsed.update((v) => !v);
    writePanelPref('library', this.collapsed());
  }

  setQuery(value: string): void {
    this.query.set(value ?? '');
  }

  toggleSection(key: string): void {
    const next = new Set(this.expanded());
    if (!next.delete(key)) next.add(key);
    this.expanded.set(next);
  }

  toggleFavorite(id: string): void {
    this.library.toggleFavorite(id);
  }

  tone(item: LibraryItem): string {
    return item.aiNode ? STAGE_TONE.ai.chip : 'bg-primary/10 text-primary';
  }

  /** Click: a plan-locked item opens the paywall; a disabled one does nothing. */
  pick(row: LibraryRow): void {
    if (row.state.disabled) return;
    if (row.state.locked) {
      if (row.item.aiNode) this.aiPlan.allowAiNode();
      else if (row.item.planFeature && row.item.planFeature in PLAN_FEATURE_SWITCH) {
        this.paywall.requireFeature(row.item.planFeature as PlanFeature);
      }
      return;
    }
    this.picked.emit(row.item);
    this.open.set(false);
  }

  onDragStart(event: DragEvent, row: LibraryRow): void {
    if (row.state.disabled || row.state.locked) {
      event.preventDefault();
      return;
    }
    event.dataTransfer?.setData(PALETTE_DRAG_TYPE, row.item.id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copy';
  }
}
