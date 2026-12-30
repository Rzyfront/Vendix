import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { catchError, of, startWith, switchMap } from 'rxjs';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { IMPORT_PERMISSIONS } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_APPLY_COPY } from '../../constants/copy/apply';
import { IMPORTS_BASE_ROUTE } from '../../constants/import-return';
import { ImportHistoryApi } from '../../services/history.api';
import type { ImportedList } from '../import-result-links/import-run-query';

/**
 * «Creado por la importación #12» in the page of a product or a customer, with
 * its link to the import (ODD §16.5, SP17). Nothing is painted for a record
 * made by hand, once undone, or for who may not read the imports.
 */
@Component({
  selector: 'app-import-created-badge',
  standalone: true,
  imports: [IconComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block empty:hidden' },
  template: `
    @if (origin(); as run) {
      <a
        class="inline-flex min-h-11 max-w-full items-center gap-1.5 text-xs font-medium text-text-secondary underline hover:text-text-primary md:min-h-8"
        [routerLink]="[baseRoute, run.public_id]"
        data-testid="import-created-badge"
      >
        <app-icon name="upload-cloud" [size]="14" class="shrink-0" aria-hidden="true" />
        <span class="min-w-0">{{ copy.createdBy(run.number) }}</span>
      </a>
    }
  `,
})
export class ImportCreatedBadgeComponent {
  private readonly api = inject(ImportHistoryApi);
  private readonly auth = inject(AuthFacade);

  readonly entity = input.required<ImportedList>();
  readonly entityId = input.required<number | null | undefined>();
  protected readonly copy = IMPORT_APPLY_COPY;
  protected readonly baseRoute = IMPORTS_BASE_ROUTE;

  private readonly asked = computed(
    () => {
      const id = this.entityId();
      return id && this.auth.hasPermission(IMPORT_PERMISSIONS.read) ? { entity: this.entity(), id } : null;
    },
    { equal: (a, b) => a?.id === b?.id && a?.entity === b?.entity },
  );
  /** A failed read is no badge: it never breaks the page it is in. */
  readonly origin = toSignal(
    toObservable(this.asked).pipe(
      switchMap((asked) =>
        asked ? this.api.origin(asked.entity, asked.id).pipe(catchError(() => of(null)), startWith(null)) : of(null),
      ),
    ),
    { initialValue: null },
  );
}
