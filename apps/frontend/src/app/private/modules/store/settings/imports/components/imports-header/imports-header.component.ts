import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';

import { BadgeComponent } from '../../../../../../../shared/components/badge/badge.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import type { StickyHeaderTab } from '../../../../../../../shared/components/sticky-header/sticky-header.component';
import { IMPORT_COMMON_COPY } from '../../constants/copy/common';
import type { ImportScreenInfo } from '../../state/import-run-screen';
import { keepImportRoom } from '../import-action-bar/import-screen-room';
import type { importStatusBadge } from '../import-status-badge/import-status-badge';

/**
 * The only header of the importer: back, where the person is («Subir · Revisar
 * · Cargar · Listo»), the status and the two sections, in one row. No
 * screen repeats any of it. On a phone the steps are «Paso 2 de 4» and a thin
 * line.
 */
@Component({
  selector: 'app-imports-header',
  standalone: true,
  imports: [BadgeComponent, ButtonComponent, IconComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="relative border-b border-border bg-surface">
      <div class="header-row flex min-h-14 items-center gap-2 px-2 py-1 md:h-16 md:py-0 md:gap-3 md:px-4">
        <div class="flex min-w-0 flex-1 items-center gap-1 md:gap-2 xl:flex-none">
          <app-button variant="ghost" size="sm" ariaLabel="Volver" customClasses="!px-2" (clicked)="back.emit()">
            <app-icon slot="icon" name="arrow-left" [size]="18" />
          </app-button>
          <div class="flex min-w-0 flex-col justify-center gap-1 md:flex-row md:items-center md:gap-3">
            <p class="truncate text-sm font-bold leading-none text-text-primary md:text-lg" data-testid="header-title">
              {{ title() }}
            </p>
            @if (note()) {
              <app-badge class="shrink-0 leading-none" variant="info" size="sm" data-testid="header-note">{{ note() }}</app-badge>
            }
            @if (step() !== null) {
              <p
                class="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs font-semibold leading-none text-text-secondary xl:hidden"
                data-testid="step-now"
              >
                <span class="whitespace-nowrap">{{ copy.stepOf(step()! + 1, steps().length) }} · {{ steps()[step()!].label }}</span>
                @if (steps()[step()!].pending) {
                  &ngsp;<span class="whitespace-nowrap text-warning" data-testid="step-now-pending">{{ copy.stepPending }}</span>
                }
              </p>
            }
            <!-- On a phone the status goes under the step, whole: beside it there is only room for its icon. -->
            @if (badge(); as status) {
              <p
                class="flex items-start gap-1 text-xs font-semibold leading-tight text-text-primary sm:hidden"
                data-testid="run-status-phone"
              >
                <app-icon [name]="status.icon" [size]="12" class="mt-px shrink-0" aria-hidden="true" />
                <span class="min-w-0">{{ status.label }}</span>
              </p>
            }
          </div>
          @if (badge(); as status) {
            <app-badge class="hidden shrink-0 sm:inline-flex" [variant]="status.variant" size="sm" data-testid="run-status">
              <span class="inline-flex items-center gap-1 whitespace-nowrap font-semibold">
                <app-icon [name]="status.icon" [size]="12" aria-hidden="true" />
                {{ status.label }}
              </span>
            </app-badge>
          }
        </div>

        @if (step() !== null) {
          <ol class="hidden min-w-0 flex-1 items-center justify-center gap-2 xl:flex" [attr.aria-label]="copy.stepsAriaLabel">
            @for (item of steps(); track item.label; let i = $index) {
              <li
                class="flex items-center gap-2 whitespace-nowrap text-sm font-semibold"
                [class]="item.state === 'now' ? 'text-text-primary' : 'text-text-secondary'"
                [attr.aria-current]="item.state === 'now' ? 'step' : null"
                [attr.data-step]="item.state"
              >
                @if (i > 0) {
                  <span
                    class="h-0.5 w-6 rounded-full 2xl:w-9"
                    [class]="item.state === 'next' ? 'bg-border' : 'bg-primary/25'"
                    aria-hidden="true"
                  ></span>
                }
                <span
                  class="inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold"
                  [class]="circle(item.state)"
                  aria-hidden="true"
                >
                  @if (item.state === 'done') {
                    <app-icon name="check" [size]="14" />
                  } @else {
                    {{ i + 1 }}
                  }
                </span>
                <span>{{ item.label }}</span>
                @if (item.state === 'done') {
                  <span class="sr-only">{{ copy.stepDone }}</span>
                }
                @if (item.pending) {
                  <span class="text-xs text-warning" data-testid="step-pending">{{ copy.stepPending }}</span>
                }
              </li>
            }
          </ol>
        }

        <nav
          role="tablist"
          class="ml-auto flex shrink-0 items-center gap-1 rounded-xl bg-text-secondary/5 p-1"
          [attr.aria-label]="copy.tabsAriaLabel"
          (keydown)="onKeydown($event)"
        >
          @for (tab of tabs(); track tab.id) {
            <a
              role="tab"
              class="inline-flex h-8 min-w-8 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 md:px-3"
              [class]="
                activeTab() === tab.id
                  ? 'bg-surface text-text-primary shadow-2xs'
                  : 'text-text-secondary hover:bg-primary/10 hover:text-text-primary'
              "
              [routerLink]="tab.route"
              [attr.data-tab-id]="tab.id"
              [attr.aria-selected]="activeTab() === tab.id"
              [attr.aria-current]="activeTab() === tab.id ? 'page' : null"
              [attr.aria-label]="tab.label"
              [attr.title]="tab.label"
              [attr.tabindex]="activeTab() === tab.id ? 0 : -1"
            >
              @if (tab.icon) {
                <app-icon [name]="tab.icon" [size]="16" aria-hidden="true" />
              }
              <span class="hidden" [class]="wide(tab.id) ? '2xl:inline' : 'md:inline'" aria-hidden="true">{{ tab.shortLabel ?? tab.label }}</span>
            </a>
          }
        </nav>
      </div>

      @if (step() !== null) {
        <div class="absolute inset-x-0 bottom-0 h-1 bg-border xl:hidden" aria-hidden="true">
          <div
            class="h-full origin-left bg-primary motion-safe:transition-transform motion-safe:duration-300"
            [style.transform]="'scaleX(' + (step()! + 1) / steps().length + ')'"
          ></div>
        </div>
      }
    </div>
  `,
  styles: `
    :host {
      display: block;
      position: sticky;
      top: 0;
      z-index: var(--z-fixed);
    }
  `,
})
export class ImportsHeaderComponent {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  /** Screen of the import; `null` or without a step (history, closures) = no steps. */
  readonly screen = input<ImportScreenInfo | null>(null);
  readonly badge = input<ReturnType<typeof importStatusBadge> | null>(null);
  readonly tabs = input.required<readonly StickyHeaderTab[]>();
  readonly activeTab = input.required<string>();
  readonly back = output<void>();

  /** Name of the section, when it is not the import itself. */
  readonly title = input<string>(IMPORT_COMMON_COPY.headerTitle);
  /** What is always true of the section («Solo consulta»): it is read at every width. */
  readonly note = input('');

  readonly copy = IMPORT_COMMON_COPY;
  readonly step = computed(() => this.screen()?.step ?? null);
  readonly steps = computed(() => {
    const now = this.step() ?? -1;
    const pending = this.screen()?.pending ?? false;
    // «Listo» is the end, not one more thing to do: once there without pendings it is done too.
    const last = this.copy.steps.length - 1;
    return this.copy.steps.map((label, i) => ({
      label,
      pending: pending && i === now,
      state: i < now || (i === last && now === last && !pending) ? 'done' : i === now ? 'now' : 'next',
    }));
  });

  constructor() {
    keepImportRoom('top');
  }

  circle(state: string): string {
    if (state === 'done') return 'bg-primary/15 text-primary-on-tint';
    return state === 'now' ? 'bg-primary text-on-primary' : 'bg-text-secondary/10 text-text-secondary';
  }

  /** Next to the steps there is only room for the names of two sections: the third shows its icon. */
  wide(tab: string): boolean {
    return tab === 'archive' && this.step() !== null;
  }

  /** Arrows, Home and End walk the tabs, as in every header of the panel. */
  onKeydown(event: KeyboardEvent): void {
    const tabs = Array.from(this.host.nativeElement.querySelectorAll<HTMLElement>('[role="tab"]'));
    const at = tabs.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (at < 0 || to === undefined) return;
    event.preventDefault();
    tabs[(to + tabs.length) % tabs.length].focus();
  }
}
