import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { catchError, map, of, startWith, switchMap } from 'rxjs';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { IMPORT_PERMISSIONS } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_APPLY_COPY } from '../../constants/copy/apply';
import { ImportRunApi } from '../../services/import-run.api';

/**
 * «Importación #12» over a list that only shows what that import loaded (ODD
 * §16.5), with its button to take the filter off. The number is asked for: the
 * URL only carries the public id. Without it (no permission, another store),
 * the chip stays: a filter that is on is always seen and can be taken off.
 */
@Component({
  selector: 'app-import-run-chip',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <span
      class="inline-flex max-w-full items-center gap-1.5 rounded-full border border-primary/25 bg-primary/10 pl-3 text-xs font-semibold text-primary-on-tint"
      data-testid="import-run-chip"
    >
      <app-icon name="upload-cloud" [size]="14" class="shrink-0" aria-hidden="true" />
      <span class="truncate">{{ label() }}</span>
      <button
        type="button"
        class="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full hover:bg-primary/15 md:h-8 md:w-8"
        [attr.aria-label]="copy.importedChipRemove"
        (click)="removed.emit()"
      >
        <app-icon name="x" [size]="14" aria-hidden="true" />
      </button>
    </span>
  `,
})
export class ImportRunChipComponent {
  private readonly api = inject(ImportRunApi);
  private readonly auth = inject(AuthFacade);

  readonly publicId = input.required<string>();
  readonly removed = output<void>();
  protected readonly copy = IMPORT_APPLY_COPY;

  /** The import to ask about; the server answers 403 to who has none of the two permissions. */
  private readonly asked = computed(() =>
    this.auth.hasPermission(IMPORT_PERMISSIONS.use) || this.auth.hasPermission(IMPORT_PERMISSIONS.read)
      ? this.publicId()
      : null,
  );
  private readonly number = toSignal(
    toObservable(this.asked).pipe(
      switchMap((id) =>
        id
          ? this.api.get(id).pipe(
              map((run) => run.number),
              catchError(() => of(null)),
              startWith(null),
            )
          : of(null),
      ),
    ),
    { initialValue: null },
  );
  readonly label = computed(() => this.copy.importedChip(this.number()));
}
