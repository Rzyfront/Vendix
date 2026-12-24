import { ChangeDetectionStrategy, Component, inject, input, output, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';

import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputsearchComponent } from '../../../../../../shared/components/inputsearch/inputsearch.component';
import { SETTINGS_CENTER_ROUTE } from '../settings-center.constant';
import { SettingsCenterService } from '../settings-center.service';
import { SettingsSearchResultsComponent } from './settings-search-results.component';

/**
 * Search box and section cards. The menu modal and the Configuración home show
 * the same thing: a list on a phone, a grid from `sm` up.
 */
@Component({
  selector: 'app-settings-sections-browser',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, IconComponent, InputsearchComponent, SettingsSearchResultsComponent],
  template: `
    <app-inputsearch
      class="mb-4 block"
      placeholder="Busca un ajuste: propina, DIAN, WhatsApp…"
      ariaLabel="Buscar un ajuste"
      [debounceTime]="0"
      (searchChange)="query.set($event)"
      (enter)="results()?.openFirst()"
    />
    @if (query().trim()) {
      <app-settings-search-results [query]="query()" (opened)="navigated.emit()" />
    } @else {
      <nav aria-label="Secciones de configuración">
        <ul class="grid grid-cols-1 gap-2 sm:grid-cols-2 sm:gap-4 lg:grid-cols-4">
          @for (section of center.sections(); track section.id) {
            <li>
              <a
                class="flex h-full items-center gap-3 rounded-2xl border p-3 transition hover:border-primary hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:flex-col sm:items-start sm:p-4"
                [class]="
                  section.id === activeSection()
                    ? 'border-primary bg-primary/5'
                    : 'border-border bg-surface'
                "
                [routerLink]="[root, section.id]"
                [attr.aria-current]="section.id === activeSection() ? 'page' : null"
                (click)="navigated.emit()"
              >
                <span class="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary-on-tint">
                  <app-icon [name]="section.icon" [size]="20" />
                </span>
                <span class="min-w-0 flex-1">
                  <span class="block text-sm font-semibold text-text-primary">{{ section.label }}</span>
                  <span class="block text-xs text-text-secondary">{{ section.hint }}</span>
                </span>
                <app-icon name="chevron-right" [size]="16" class="shrink-0 text-text-secondary sm:hidden" />
              </a>
            </li>
          }
        </ul>
      </nav>
    }
  `,
})
export class SettingsSectionsBrowserComponent {
  protected readonly center = inject(SettingsCenterService);
  protected readonly root = SETTINGS_CENTER_ROUTE;

  readonly activeSection = input<string | null>(null);
  /** A section or a setting was opened. */
  readonly navigated = output<void>();

  protected readonly query = signal('');
  protected readonly results = viewChild(SettingsSearchResultsComponent);
}
