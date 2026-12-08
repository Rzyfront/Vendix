import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { ScrollableTabsComponent } from '../../../../../../shared/components/scrollable-tabs/scrollable-tabs.component';

/** One tab of an editor's «Qué editar» strip (Bloques, Diseño, Código HTML…). */
export interface TemplateEditTab<T extends string = string> {
  id: T;
  label: string;
  icon: string;
}

let nextTabsId = 0;

/**
 * QUI-1199 (P15, r2 H18) · «Qué editar» card of the print and email editors:
 * the layer-4 tab strip (`app-scrollable-tabs`, `size="sm"`) in its WAI-ARIA
 * mode — one tab in the Tab order (roving tabindex), arrows / Inicio / Fin move
 * and select, and each tab is tied to the panel with `aria-controls` /
 * `aria-labelledby` — and the panel.
 *
 * Presentational: the page owns the selected tab and what each one shows
 * (projected content).
 */
@Component({
  selector: 'app-template-edit-tabs',
  standalone: true,
  imports: [ScrollableTabsComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col overflow-hidden rounded-2xl border border-border bg-surface">
      <div class="border-b border-border bg-surface-secondary px-1">
        <app-scrollable-tabs
          size="sm"
          [tabs]="tabs()"
          [activeTab]="active()"
          [ariaLabel]="label()"
          [panelId]="panelId"
          [tabTestIdPrefix]="testIdPrefix()"
          (tabChange)="onTabChange($event)"
        />
      </div>
      <div
        role="tabpanel"
        tabindex="0"
        class="focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
        [class]="panelClass()"
        [id]="panelId"
        [attr.aria-labelledby]="activeTabId()"
      >
        <ng-content />
      </div>
    </div>
  `,
})
export class TemplateEditTabsComponent<T extends string = string> {
  readonly tabs = input.required<ReadonlyArray<TemplateEditTab<T>>>();
  readonly active = input.required<T>();
  readonly label = input('Qué editar');
  /** Padding of the panel (the email designer goes edge to edge). */
  readonly panelClass = input('');
  /** `data-testid` of each tab: prefix + tab id. */
  readonly testIdPrefix = input('template-edit-tab-');

  readonly selected = output<T>();

  private readonly uid = `template-edit-tabs-${nextTabsId++}`;
  protected readonly panelId = `${this.uid}-panel`;

  /** Same id `app-scrollable-tabs` gives the active tab in its tablist mode. */
  protected readonly activeTabId = computed(() => `${this.panelId}-tab-${this.active()}`);

  /** The strip emits the id of one of `tabs()`. */
  protected onTabChange(id: string): void {
    this.selected.emit(id as T);
  }
}
