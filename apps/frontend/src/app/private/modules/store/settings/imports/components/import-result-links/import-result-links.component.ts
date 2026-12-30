import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import type { ImportRunView } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_APPLY_COPY } from '../../constants/copy/apply';
import { IMPORTED_LISTS, IMPORT_RUN_PARAM, type ImportedList } from './import-run-query';

const LISTS: readonly { list: ImportedList; icon: string }[] = [
  { list: 'products', icon: 'package' },
  { list: 'customers', icon: 'users' },
];

/**
 * «Ver productos importados» and «Ver clientes importados» of «Listo» (ODD
 * §16.5, SP17): one link per list this import wrote in, if the person may open it.
 */
@Component({
  selector: 'app-import-result-links',
  standalone: true,
  imports: [IconComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block empty:hidden' },
  template: `
    @if (links().length > 0) {
      <nav class="flex flex-wrap gap-x-4 gap-y-1" [attr.aria-label]="copy.importedLabel">
        @for (link of links(); track link.list) {
          <a
            class="inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-text-primary underline md:min-h-8"
            [routerLink]="link.route"
            [queryParams]="link.params"
            [attr.data-testid]="'see-imported-' + link.list"
          >
            <app-icon [name]="link.icon" [size]="14" aria-hidden="true" />
            {{ link.label }}
          </a>
        }
      </nav>
    }
  `,
})
export class ImportResultLinksComponent {
  private readonly auth = inject(AuthFacade);

  readonly run = input.required<ImportRunView>();
  protected readonly copy = IMPORT_APPLY_COPY;

  readonly links = computed(() => {
    const run = this.run();
    // Undone whole: there is nothing left to see.
    if (run.status === 'reverted') return [];
    return LISTS.filter(({ list }) => this.auth.hasPermission(IMPORTED_LISTS[list].permission) && this.wrote(run, list)).map(
      ({ list, icon }) => ({
        list,
        icon,
        label: this.copy.seeImported[list],
        route: IMPORTED_LISTS[list].route,
        params: { ...IMPORTED_LISTS[list].params, [IMPORT_RUN_PARAM]: run.public_id },
      }),
    );
  });

  /** Some row of a table of that module was created or updated. */
  private wrote(run: ImportRunView, list: ImportedList): boolean {
    const own = new Set(run.tables.filter((table) => table.target === list).map((table) => table.table_id));
    if (own.size === 0) return false;
    if (!run.tally) return run.counters.created + run.counters.updated > 0;
    return run.tally.tables.some(
      ({ table_id, outcomes }) => own.has(table_id) && !!outcomes && outcomes.created + outcomes.updated > 0,
    );
  }
}
