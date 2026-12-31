import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../../../shared/components/modal/modal.component';
import { SpinnerComponent } from '../../../../../../../../shared/components/spinner/spinner.component';
import { ImportReconciliationApi, type ReconciliationCandidate, type ReconciliationReport } from '../../../services/reconciliation.api';
import { archiveErrorText } from '../../archive/archive-error';
import { IMPORT_RECONCILIATION_COPY } from './reconciliation.copy';

/** Which other imports came from the same previous system. */
@Component({
  selector: 'app-import-reconciliation-imports-modal',
  standalone: true,
  imports: [ButtonComponent, ModalComponent, SpinnerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal [isOpen]="true" size="md" [fullScreenOnMobile]="true" [title]="copy.groupTitle" (isOpenChange)="onOpenChange($event)">
      <div class="flex flex-col gap-3">
        <p class="text-sm text-text-secondary">{{ copy.groupHint }}</p>
        @if (candidates(); as list) {
          @if (list.length === 0) {
            <p class="text-sm text-text-primary">{{ copy.groupEmpty }}</p>
          }
          <ul class="flex flex-col divide-y divide-border">
            @for (candidate of list; track candidate.public_id) {
              <li>
                <label class="flex min-h-11 cursor-pointer items-start gap-3 py-2.5 text-sm">
                  <input
                    type="checkbox"
                    class="mt-0.5 h-4 w-4 shrink-0 accent-primary"
                    [checked]="chosen().has(candidate.public_id)"
                    [attr.data-import]="candidate.public_id"
                    (change)="toggle(candidate.public_id)"
                  />
                  <span class="min-w-0">
                    <span class="block font-semibold text-text-primary">{{ copy.importName(candidate.number) }} · {{ candidate.date }}</span>
                    <span class="block break-words text-text-secondary">{{ candidate.file_names.join(', ') }}</span>
                    @if (candidate.state) {
                      <span class="block break-words text-xs text-text-primary" data-testid="import-state">{{ candidate.state }}</span>
                    }
                    @if (candidate.with.length > 0) {
                      <span class="block break-words text-xs text-text-secondary">{{ copy.groupWith(candidate.with) }}</span>
                    }
                  </span>
                </label>
              </li>
            }
          </ul>
          @if (cut()) {
            <p class="text-xs text-text-secondary">{{ copy.groupMore }}</p>
          }
        } @else if (!problem()) {
          <app-spinner [center]="true" />
        }
        @if (problem()) {
          <p class="text-sm text-error" role="alert">{{ problem() }}</p>
        }
      </div>
      <div slot="footer" class="flex flex-wrap justify-end gap-2">
        <app-button variant="outline" (clicked)="closed.emit()">{{ copy.cancel }}</app-button>
        <app-button variant="primary" [disabled]="!candidates()?.length" [loading]="busy()" (clicked)="save()">{{ copy.save }}</app-button>
      </div>
    </app-modal>
  `,
})
export class ReconciliationImportsModalComponent {
  private readonly api = inject(ImportReconciliationApi);
  private readonly destroyRef = inject(DestroyRef);

  readonly publicId = input.required<string>();
  readonly saved = output<ReconciliationReport>();
  readonly closed = output<void>();

  readonly copy = IMPORT_RECONCILIATION_COPY;
  readonly candidates = signal<readonly ReconciliationCandidate[] | null>(null);
  readonly chosen = signal<ReadonlySet<string>>(new Set());
  readonly problem = signal('');
  /** There may be older ones that are not here. */
  readonly cut = computed(() => (this.candidates() ?? []).reduce((n, { with: kin }) => n + 1 + kin.length, 0) >= this.copy.groupLimit);
  readonly busy = signal(false);

  constructor() {
    effect((onCleanup) => {
      const request = this.api.imports(this.publicId()).subscribe({
        next: (list) => {
          this.candidates.set(list);
          this.chosen.set(new Set(list.filter(({ included }) => included).map(({ public_id }) => public_id)));
        },
        error: async (error: unknown) => this.problem.set(await archiveErrorText(error, this.copy.error)),
      });
      onCleanup(() => request.unsubscribe());
    });
  }

  toggle(publicId: string): void {
    const next = new Set(this.chosen());
    if (!next.delete(publicId)) next.add(publicId);
    this.chosen.set(next);
  }

  save(): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.problem.set('');
    this.api
      .saveImports(this.publicId(), [...this.chosen()])
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (report) => this.saved.emit(report),
        error: async (error: unknown) => {
          this.problem.set(await archiveErrorText(error, this.copy.groupError));
          this.busy.set(false);
        },
      });
  }

  onOpenChange(open: boolean): void {
    if (!open) this.closed.emit();
  }
}
