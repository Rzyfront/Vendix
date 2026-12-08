import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  input,
  output,
  viewChildren,
} from '@angular/core';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';

/** One tab of an editor's «Qué editar» strip (Bloques, Diseño, Código HTML…). */
export interface TemplateEditTab<T extends string = string> {
  id: T;
  label: string;
  icon: string;
}

let nextTabsId = 0;

/**
 * QUI-1199 (P15) · «Qué editar» card of the print and email editors: a tab
 * strip and its panel, following the WAI-ARIA tabs pattern — one tab in the
 * Tab order (roving tabindex), arrows / Inicio / Fin move and select, and
 * each tab is tied to the panel with `aria-controls` / `aria-labelledby`.
 *
 * Presentational: the page owns the selected tab and what each one shows
 * (projected content).
 */
@Component({
  selector: 'app-template-edit-tabs',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col overflow-hidden rounded-2xl border border-border bg-surface">
      <div
        class="flex gap-1 overflow-x-auto border-b border-border bg-surface-secondary p-1"
        role="tablist"
        [attr.aria-label]="label()"
        (keydown)="onKeydown($event)"
      >
        @for (tab of tabs(); track tab.id) {
          <button
            #tabButton
            type="button"
            role="tab"
            class="flex min-h-9 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            [class.bg-surface]="active() === tab.id"
            [class.text-primary]="active() === tab.id"
            [class.shadow-2xs]="active() === tab.id"
            [class.text-text-secondary]="active() !== tab.id"
            [id]="tabId(tab.id)"
            [attr.aria-selected]="active() === tab.id"
            [attr.aria-controls]="panelId"
            [attr.tabindex]="active() === tab.id ? 0 : -1"
            [attr.data-testid]="testIdPrefix() + tab.id"
            (click)="selected.emit(tab.id)"
          >
            <app-icon [name]="tab.icon" [size]="14" />
            {{ tab.label }}
          </button>
        }
      </div>
      <div
        role="tabpanel"
        tabindex="0"
        class="focus-visible:outline-none"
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
  private readonly tabButtons = viewChildren<ElementRef<HTMLButtonElement>>('tabButton');

  protected readonly activeTabId = computed(() => this.tabId(this.active()));

  protected tabId(id: T): string {
    return `${this.uid}-tab-${id}`;
  }

  /** Arrows wrap around; Inicio / Fin jump to the ends. The new tab is selected and focused. */
  protected onKeydown(event: KeyboardEvent): void {
    const tabs = this.tabs();
    if (!tabs.length) return;
    const current = Math.max(
      0,
      tabs.findIndex((tab) => tab.id === this.active()),
    );
    const next = (() => {
      switch (event.key) {
        case 'ArrowRight':
          return (current + 1) % tabs.length;
        case 'ArrowLeft':
          return (current - 1 + tabs.length) % tabs.length;
        case 'Home':
          return 0;
        case 'End':
          return tabs.length - 1;
        default:
          return null;
      }
    })();
    if (next === null) return;
    event.preventDefault();
    this.selected.emit(tabs[next].id);
    this.tabButtons()[next]?.nativeElement.focus();
  }
}
