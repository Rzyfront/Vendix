import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IMPORT_ARCHIVE_COPY } from '../../constants/copy/archive';
import { IMPORTS_BASE_ROUTE } from '../../constants/import-return';
import { ImportArchiveApi } from '../../services/archive.api';
import { archiveError } from './archive-error';

/** Why it was not made, and the import it speaks of when this person can open it. */
interface Refused {
  text: string;
  /** This file already loaded these data: it may be done again, knowing it. */
  repeated: boolean;
  import: { public_id: string; label: string } | null;
}

/**
 * «Importar ahora» of a table that stayed out (ODD §18.2): a new import of the
 * kept file, without uploading it. It goes to that import, where it is reviewed
 * and confirmed as any other.
 */
@Component({
  selector: 'app-import-archive-import-now',
  standalone: true,
  imports: [ButtonComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (refused(); as why) {
      <p class="mb-2 text-sm text-text-primary" role="alert" data-testid="import-now-problem">
        {{ why.text }}
        @if (why.import; as other) {
          <a
            class="whitespace-nowrap rounded-md font-semibold text-primary-on-tint underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
            [routerLink]="[importsRoute, other.public_id]"
            >{{ other.label }}</a
          >
        }
      </p>
    }
    <app-button
      variant="outline"
      size="sm"
      [loading]="making()"
      [ariaLabel]="repeated() ? copy.importAgainOf(name()) : copy.importNowOf(name())"
      (clicked)="start()"
      >{{ repeated() ? copy.importAgain : copy.importNow }}</app-button
    >
  `,
})
export class ImportArchiveImportNowComponent {
  private readonly api = inject(ImportArchiveApi);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  readonly archiveId = input.required<number>();
  readonly name = input.required<string>();

  readonly copy = IMPORT_ARCHIVE_COPY;
  readonly importsRoute = IMPORTS_BASE_ROUTE;
  readonly making = signal(false);
  readonly refused = signal<Refused | null>(null);
  readonly repeated = computed(() => this.refused()?.repeated ?? false);

  start(): void {
    if (this.making()) return;
    const again = this.repeated();
    this.making.set(true);
    this.api
      .importNow(this.archiveId(), again)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ public_id }) => void this.router.navigate([IMPORTS_BASE_ROUTE, public_id]),
        error: async (error: unknown) => {
          const { text, details } = await archiveError(error, this.copy.importError);
          const { reason, run_public_id, run_number } = (details ?? {}) as Record<string, unknown>;
          this.refused.set({
            text,
            // A failure on the way does not forget that the person already chose to do it again.
            repeated: again || reason === 'already_imported',
            import:
              typeof run_public_id === 'string' && run_public_id
                ? {
                    public_id: run_public_id,
                    label: typeof run_number === 'number' ? this.copy.seeImport(run_number) : this.copy.seeThatImport,
                  }
                : null,
          });
          this.making.set(false);
        },
      });
  }
}
