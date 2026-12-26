import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { AlertBannerComponent } from '../../../../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { importUndoUntil } from '../../../../../../../shared/constants/import-decisions';
import type { ImportTargetKey } from '../../../../../../../shared/constants/imports-contract';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { formatStoreDate } from '../../../../../../../shared/utils/date.util';
import { IMPORT_CONFIRM_COPY } from '../../constants/copy/apply';
import { IMPORT_TARGET_LABELS } from '../../constants/copy/common';
import { importShortDate } from '../../constants/copy/history';
import { IMPORT_REVIEW_COPY, importChoicesOn } from '../../constants/copy/review';
import { IMPORT_TARGET_ICONS } from '../../constants/import-target-icons';
import { importBlockedTables, importReplacedRows, importReviewSummary, importTableStaysOut } from '../../pages/run/review/review-model';
import { ImportApplyApi } from '../../services/apply.api';
import type { ImportReviewView } from '../../services/review.api';

interface ConfirmLine {
  key: string;
  icon: string;
  css: string;
  text: string;
}

/**
 * «Confirmar» (ODD §14.4, §14.9 «Entrega básica», §18.4): the last look
 * before writing anything. It opens over «Revisar» with the same view, so its
 * figures are the ones on screen; the server only loads that revision.
 * Replacing records asks for its own box (§18.4.3): an empty cell clears data.
 */
@Component({
  selector: 'app-import-confirm-modal',
  standalone: true,
  imports: [AlertBannerComponent, ButtonComponent, IconComponent, ModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="true"
      [title]="saveOnly() ? copy.saveTitle : copy.title(total())"
      size="md"
      [fullScreenOnMobile]="!saveOnly()"
      [canClose]="canClose"
      (isOpenChange)="onOpenChange($event)"
    >
      <div class="flex flex-col gap-3 text-sm text-text-primary">
        @if (saveOnly()) {
          <p>{{ copy.saveText }}</p>
        } @else {
          @if (tally(); as text) {
            <p class="font-semibold" data-testid="tally">{{ text }}</p>
          }
          <ul class="flex flex-col gap-2" [attr.aria-label]="copy.linesLabel">
            @for (line of lines(); track line.key) {
              <li class="flex items-start gap-2" [attr.data-line]="line.key">
                <app-icon [name]="line.icon" [size]="16" [class]="'mt-0.5 shrink-0 ' + line.css" aria-hidden="true" />
                <span class="min-w-0">{{ line.text }}</span>
              </li>
            }
          </ul>
          @if (summary().replace > 0) {
            <div class="flex flex-col gap-1 rounded-xl border border-warning/25 p-3">
              <label class="flex min-h-8 cursor-pointer items-start gap-2">
                <input
                  #replaceBox
                  type="checkbox"
                  class="mt-1 accent-primary"
                  data-testid="accept-replace"
                  aria-required="true"
                  [checked]="acceptsReplace()"
                  [disabled]="sending()"
                  [attr.aria-invalid]="replaceMissing() ? 'true' : null"
                  [attr.aria-describedby]="replaceMissing() ? 'import-replace-missing' : null"
                  (change)="onAcceptReplace(replaceBox.checked)"
                />
                <span class="min-w-0">{{ copy.replaceConfirm(summary().replace) }}</span>
              </label>
              @if (replaceMissing()) {
                <p id="import-replace-missing" class="flex items-center gap-1 text-xs text-error" role="alert">
                  <app-icon name="alert-circle" [size]="12" aria-hidden="true" />
                  {{ copy.replaceMissing }}
                </p>
              }
            </div>
          }
          <p class="text-xs text-text-secondary" data-testid="not-undone">{{ copy.notUndone(undoUntil()) }}</p>
        }
        @if (error()) {
          <div role="alert">
            <app-alert-banner tone="token" variant="danger" icon="alert-circle">{{ error() }}</app-alert-banner>
          </div>
        }
      </div>
      <div slot="footer" class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <app-button variant="outline" [disabled]="sending()" (clicked)="closed.emit()">{{ copy.back }}</app-button>
        <app-button variant="primary" [loading]="sending()" data-testid="confirm" (clicked)="confirm()">{{
          saveOnly() ? copy.saveAction : copy.title(total())
        }}</app-button>
      </div>
    </app-modal>
  `,
})
export class ImportConfirmModalComponent {
  private readonly api = inject(ImportApplyApi);
  private readonly currency = inject(CurrencyFormatService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);

  /** The import exactly as «Revisar» shows it. */
  readonly view = input.required<ImportReviewView>();
  readonly mode = input.required<'load' | 'save_only'>();

  readonly closed = output<void>();
  /** The load is on its way: read the import again. */
  readonly confirmed = output<void>();
  /** Something changed since the person looked: back to «Revisar», which says it. */
  readonly conflict = output<void>();
  /** The server refused it and the modal says why; the import may have moved on in another tab. */
  readonly refused = output<void>();

  readonly copy = IMPORT_CONFIRM_COPY;
  readonly sending = signal(false);
  readonly error = signal('');
  /** While the answer is on its way the load may already have started. */
  readonly canClose = (): boolean => !this.sending();

  readonly saveOnly = computed(() => this.mode() === 'save_only');
  readonly summary = computed(() => importReviewSummary(this.view()));
  readonly total = computed(() => this.summary().create + this.summary().update + this.summary().replace);

  /** Each option apart, once the person chooses what to do with the repeated ones. */
  readonly tally = computed(() => {
    const { create, update, replace, existing, possible, other_store } = this.summary();
    const keep = existing + possible + other_store;
    return importChoicesOn() && update + replace + keep > 0 ? this.copy.tally({ create, update, replace, keep }) : '';
  });

  private readonly replaceBox = viewChild<ElementRef<HTMLInputElement>>('replaceBox');
  readonly acceptsReplace = signal(false);
  readonly replaceMissing = signal(false);

  /** The 7 days count from the end of the load: at least until this day. */
  readonly undoUntil = computed(() => {
    const tz = this.settings.timezone();
    const now = new Date();
    return importShortDate(formatStoreDate(importUndoUntil(now), tz), formatStoreDate(now, tz));
  });

  readonly lines = computed<ConfirmLine[]>(() => {
    const sum = this.summary();
    const leftOut = sum.excluded + sum.skipped + sum.left_out + sum.out_of_scope;
    const muted = 'text-text-secondary';
    const lines: (ConfirmLine | false)[] = [
      ...this.modules(),
      ...this.stock(),
      sum.existing > 0 && { key: 'existing', icon: 'copy', css: muted, text: this.copy.existing(sum.existing) },
      sum.possible > 0 && { key: 'possible', icon: 'copy', css: muted, text: this.copy.possible(sum.possible) },
      sum.other_store > 0 && { key: 'other_store', icon: 'copy', css: muted, text: this.copy.otherStore(sum.other_store) },
      sum.errors > 0 && { key: 'errors', icon: 'alert-circle', css: 'text-error', text: this.copy.errors(sum.errors) },
      leftOut > 0 && { key: 'left_out', icon: 'ban', css: muted, text: this.copy.leftOut(leftOut) },
    ];
    return lines.filter((line): line is ConfirmLine => line !== false);
  });

  confirm(): void {
    if (this.sending()) return;
    if (!this.saveOnly() && this.summary().replace > 0 && !this.acceptsReplace()) {
      this.replaceMissing.set(true);
      this.replaceBox()?.nativeElement.focus();
      return;
    }
    const { public_id, revision } = this.view();
    this.sending.set(true);
    this.error.set('');
    this.api
      .confirm(public_id, { revision, skip_invalid: this.summary().errors > 0 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => this.confirmed.emit(),
        error: (error: unknown) => this.onError(error),
      });
  }

  onAcceptReplace(accepted: boolean): void {
    this.acceptsReplace.set(accepted);
    this.replaceMissing.set(false);
  }

  onOpenChange(open: boolean): void {
    if (!open) this.closed.emit();
  }

  /** One line per module that writes something. */
  private modules(): ConfirmLine[] {
    const { tables, missing_permissions } = this.view();
    const blocked = importBlockedTables(missing_permissions ?? []);
    const byTarget = new Map<ImportTargetKey, { create: number; update: number; replace: number }>();
    for (const table of tables) {
      if (!table.target || importTableStaysOut(table) || blocked.has(table.table_id)) continue;
      const sum = byTarget.get(table.target) ?? { create: 0, update: 0, replace: 0 };
      const replaced = importReplacedRows(table);
      sum.create += table.counts.create;
      sum.update += table.counts.update - replaced;
      sum.replace += replaced;
      byTarget.set(table.target, sum);
    }
    return [...byTarget]
      .filter(([, sum]) => sum.create + sum.update + sum.replace > 0)
      .map(([target, sum]) => ({
        key: target,
        icon: IMPORT_TARGET_ICONS[target],
        css: 'text-text-secondary',
        text: this.copy.line(IMPORT_TARGET_LABELS[target], sum.create, sum.update, sum.replace),
      }));
  }

  /** Changes to the inventory and to the accounting, told apart with their own icon. */
  private stock(): ConfirmLine[] {
    const entry = this.view().stock_entry;
    if (!entry) return [];
    const account = (value: { code: string; name: string } | null): string => (value ? `${value.code} ${value.name}` : '');
    const texts: string[] = [this.copy.stock];
    if (entry.applies && entry.entries_count > 0) {
      const entries = IMPORT_REVIEW_COPY.stockEntries(
        entry.entries_count,
        this.currency.format(entry.total),
        account(entry.debit_account),
        account(entry.credit_account),
      );
      texts.push(`${entries}. ${this.copy.stockEntriesStay}`);
    }
    if (entry.counts) {
      texts.push(this.copy.stockCounts);
      for (const kind of ['surplus', 'shrinkage'] as const) {
        const side = entry.counts[kind];
        if (!entry.applies || side.entries_count === 0) continue;
        const entries = IMPORT_REVIEW_COPY.stockCountEntries(
          kind,
          side.entries_count,
          this.currency.format(side.total),
          account(side.debit_account),
          account(side.credit_account),
        );
        texts.push(`${entries}. ${this.copy.stockEntriesStay}`);
      }
    }
    const costless = entry.without_cost + (entry.counts?.without_cost ?? 0);
    if (entry.applies && costless > 0) texts.push(IMPORT_REVIEW_COPY.stockWithoutCost(costless));
    if (entry.without_location > 0) texts.push(this.copy.stockWithoutLocation(entry.without_location));
    return texts.map((text, index) => ({
      key: `stock:${index}`,
      icon: 'alert-triangle',
      css: 'text-warning',
      text,
    }));
  }

  private onError(error: unknown): void {
    this.sending.set(false);
    const { errorCode, devMessage } = parseApiError(error);
    if (errorCode === 'IMPORT_RUN_REVISION_CONFLICT') {
      this.conflict.emit();
      return;
    }
    if (errorCode === 'IMPORT_SPLIT_ORDER') {
      // «Carga primero la parte 1» is a strip of «Revisar», with its link.
      this.closed.emit();
      this.refused.emit();
      return;
    }
    // What the importer refuses comes with its reason and what to do.
    const status = (error as { status?: number })?.status;
    const explained = (status === 409 || status === 503) && errorCode !== null && !!devMessage;
    this.error.set(explained ? devMessage : this.saveOnly() ? this.copy.saveError : this.copy.error);
    if (status === 409) this.refused.emit();
  }
}
