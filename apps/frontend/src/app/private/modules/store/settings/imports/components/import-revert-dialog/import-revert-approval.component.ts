import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import type { ImportRevertPreview } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVERT_COPY } from '../../constants/copy/revert';
import { ImportRevertApi, type ImportRevertRequest } from '../../services/revert.api';
import { importRevertErrorText, importRevertTally } from './import-revert-model';

/**
 * Stock of a store that approves its adjustments (§9.4, §14.4): how many wait,
 * asking for them and how the requests go. The rest is undone without waiting.
 */
@Component({
  selector: 'app-import-revert-approval',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (approval(); as state) {
      <div class="flex items-start gap-2 text-sm text-text-primary" data-testid="approval">
        <app-icon name="shield-alert" [size]="16" class="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
        <div class="flex min-w-0 flex-col items-start gap-1.5">
          @if (needed() > 0) {
            <p>{{ copy.approvalNeeded(needed()) }}</p>
          }
          @if (holds(); as text) {
            <p class="text-text-secondary" data-testid="approval-holds">{{ text }}</p>
          }
          @if (state.pending > 0) {
            <p class="text-text-secondary">{{ copy.approvalWaiting(state.approved, state.requested) }}</p>
          }
          @for (rejection of state.rejections ?? []; track $index) {
            <p class="break-words" data-testid="approval-rejected">{{ copy.approvalRejectedBy(rejection) }}</p>
          }
          @if (state.rejected > 0 && !state.rejections) {
            <p class="text-text-secondary">{{ copy.approvalRejected(state.rejected) }}</p>
          }
          @if (unasked()) {
            <app-button
              variant="outline"
              size="sm"
              data-testid="approval-request"
              [loading]="sending()"
              (clicked)="ask()"
            >
              <app-icon slot="icon" name="shield-alert" [size]="14" />
              {{ copy.approvalAction }}
            </app-button>
          }
          @if (error()) {
            <p class="text-error" role="alert">{{ error() }}</p>
          }
        </div>
      </div>
    }
  `,
})
export class ImportRevertApprovalComponent {
  private readonly api = inject(ImportRevertApi);
  private readonly destroyRef = inject(DestroyRef);

  readonly publicId = input.required<string>();
  /** What is about to be undone: only that is asked for. */
  readonly request = input.required<ImportRevertRequest>();
  readonly preview = input.required<ImportRevertPreview>();
  /** The requests were sent: read the preview again. */
  readonly requested = output<void>();

  readonly copy = IMPORT_REVERT_COPY;
  readonly sending = signal(false);
  readonly error = signal('');
  readonly approval = computed(() => this.preview().approval ?? null);
  /** The rejected ones no longer wait: they have their own line. */
  readonly needed = computed(() => {
    const state = this.approval();
    if (!state) return 0;
    return state.required - (state.rejections ?? []).reduce((sum, { count }) => sum + count, 0);
  });
  readonly unasked = computed(() => {
    const state = this.approval();
    if (!state) return false;
    // An approved one may still wait behind another of the same product: there is nothing to ask for it.
    return state.unrequested === undefined ? state.required > state.pending + state.rejected : state.unrequested > 0;
  });
  /** Products that stay with their stock: not counted among the ones that cannot be undone. */
  readonly holds = computed(() => {
    const rows = (this.preview().records ?? []).filter(({ target }) => target === 'products');
    const { count, text } = importRevertTally(rows, 'approval');
    return count > 0 ? this.copy.approvalHolds(text, count) : '';
  });

  ask(): void {
    if (this.sending()) return;
    this.sending.set(true);
    this.error.set('');
    this.api
      .requestApproval(this.publicId(), this.request())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.sending.set(false);
          this.requested.emit();
        },
        error: (error: unknown) => {
          this.sending.set(false);
          this.error.set(importRevertErrorText(error, this.copy.approvalError));
        },
      });
  }
}
