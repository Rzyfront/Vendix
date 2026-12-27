import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import { catchError, map, of } from 'rxjs';

import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { highlightTokenParts } from '../../../../../../shared/utils/highlight-parts';
import { VendixWhatsappService } from '../../../my-notifications/vendix-whatsapp.service';
import type { SettingEntry } from '../settings-catalog';
import { SettingsCenterService } from '../settings-center.service';
import { settingLink, settingsTabOf } from '../settings-link';
import { searchSettings } from '../settings-search';

const MAX_RESULTS = 12;
const WHATSAPP_ENTRIES = ['avisos-whatsapp', 'vex-whatsapp'];

/** Results of the settings search; each one opens the setting directly. */
@Component({
  selector: 'app-settings-search-results',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, IconComponent],
  template: `
    <p class="sr-only" role="status">{{ status() }}</p>
    @if (results().length) {
      <ul class="flex flex-col gap-1" aria-label="Ajustes encontrados">
        @for (entry of results(); track entry.id) {
          <li>
            <a
              class="flex min-h-11 items-center gap-3 rounded-xl px-3 py-2 transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              [routerLink]="link(entry).route"
              [queryParams]="link(entry).queryParams"
              [fragment]="link(entry).fragment"
              (click)="opened.emit(entry)"
            >
              <span class="min-w-0 flex-1">
                <span class="block truncate text-sm font-semibold text-text-primary">
                  @for (part of parts(entry.name); track $index) {
                    <span [class.text-primary-on-tint]="part.hit" [class.underline]="part.hit">{{ part.text }}</span>
                  }
                </span>
                <span class="block truncate text-xs text-text-secondary">{{ place(entry) }}</span>
              </span>
              <app-icon name="chevron-right" [size]="16" class="shrink-0 text-text-secondary" />
            </a>
          </li>
        }
      </ul>
    } @else {
      <p class="px-3 py-6 text-center text-sm text-text-secondary">Sin resultados</p>
    }
  `,
})
export class SettingsSearchResultsComponent {
  private readonly center = inject(SettingsCenterService);
  private readonly router = inject(Router);

  /** Rows that only exist where Vendix offers its WhatsApp (QUI-1380). */
  private readonly hidden = toSignal(
    inject(VendixWhatsappService).store().pipe(
      map(({ available, enabled, assistant_enabled }) => [
        ...(available || enabled ? [] : ['avisos-whatsapp']),
        ...(available || assistant_enabled ? [] : ['vex-whatsapp']),
      ]),
      catchError(() => of(WHATSAPP_ENTRIES)),
    ),
    { initialValue: WHATSAPP_ENTRIES },
  );
  private readonly entries = computed(() =>
    this.center.entries().filter(({ id }) => !this.hidden().includes(id)),
  );

  readonly query = input.required<string>();
  readonly opened = output<SettingEntry>();

  readonly results = computed(() =>
    searchSettings(this.entries(), this.query()).slice(0, MAX_RESULTS),
  );
  protected readonly status = computed(() => {
    const count = this.results().length;
    return count === 1 ? '1 ajuste' : `${count} ajustes`;
  });

  /** Enter in the search box opens the best match. */
  openFirst(): void {
    const [entry] = this.results();
    if (!entry) return;
    const { route, queryParams, fragment } = settingLink(entry);
    void this.router.navigate([route], { queryParams, fragment });
    this.opened.emit(entry);
  }

  protected readonly link = settingLink;

  protected parts(text: string) {
    return highlightTokenParts(text, this.query());
  }

  /** «Ventas y POS › Propinas»; a group named as its section or setting is not repeated. */
  protected place({ name, sectionLabel, group }: SettingEntry): string {
    if (group.searchOnly) return group.label;
    const { label } = settingsTabOf(group);
    return label === sectionLabel || label === name ? sectionLabel : `${sectionLabel} › ${label}`;
  }
}
