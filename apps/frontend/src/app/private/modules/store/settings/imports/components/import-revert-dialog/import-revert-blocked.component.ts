import { ChangeDetectionStrategy, Component, computed, input, linkedSignal, signal } from '@angular/core';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import type { ImportRevertPreview } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVERT_COPY, importRevertReasonText } from '../../constants/copy/revert';
import { importRevertTally } from './import-revert-model';

/** Lines painted at first; the file has the rest (§14.4). */
const FIRST_BLOCKED = 20;

/**
 * «14 no se pueden deshacer · Ver cuáles»: file, place, record and reason, as
 * the server names them. The ones waiting for an approval have their own line.
 * What goes inside (the download) is painted under the list.
 */
@Component({
  selector: 'app-import-revert-blocked',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (total() > 0) {
      <div class="flex flex-col gap-2" data-testid="blocked">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p class="flex min-w-0 items-start gap-2 text-sm text-text-primary">
            <app-icon name="lock" [size]="16" class="mt-0.5 shrink-0 text-text-secondary" aria-hidden="true" />
            <span class="min-w-0">{{ title() }}</span>
          </p>
          <app-button variant="ghost" size="sm" data-testid="blocked-toggle" (clicked)="open.set(!open())">{{
            open() ? copy.blockedHide : copy.blockedShow
          }}</app-button>
        </div>
        @if (tally()?.extra; as extra) {
          <p class="pl-6 text-xs text-text-secondary" data-testid="blocked-extra">{{ copy.blockedExtra(extra) }}</p>
        }
        @if (open()) {
          <ul class="flex flex-col gap-1.5 pl-6 text-xs text-text-secondary">
            @for (line of lines(); track $index) {
              <li class="break-words">
                {{ line.place }} · <span class="font-medium text-text-primary">{{ line.reason }}</span>
              </li>
            }
            @if (!inFile() && hidden() > 0) {
              <li>
                <app-button variant="ghost" size="sm" data-testid="blocked-more" (clicked)="all.set(true)">{{
                  copy.blockedMore(hidden())
                }}</app-button>
              </li>
            } @else if (unlisted() > 0) {
              <li data-testid="blocked-rest">{{ inFile() ? copy.blockedAll(total()) : copy.blockedRest(unlisted()) }}</li>
            }
          </ul>
        }
        <ng-content />
      </div>
    }
  `,
})
export class ImportRevertBlockedComponent {
  readonly preview = input.required<ImportRevertPreview>();
  /** The download is painted right under the list and has the ones not listed; without it, they are asked for here. */
  readonly inFile = input(false);

  readonly copy = IMPORT_REVERT_COPY;
  readonly open = signal(false);
  readonly all = linkedSignal<ImportRevertPreview, boolean>({ source: this.preview, computation: () => false });

  /** The server counts records; without them, items. */
  readonly tally = computed(() => {
    const { records } = this.preview();
    return records ? importRevertTally(records, 'blocked') : null;
  });
  readonly title = computed(() => {
    const tally = this.tally();
    return tally ? this.copy.blockedText(tally.text, tally.count) : this.copy.blocked(this.total());
  });
  private readonly listed = computed(() => {
    const { blocked, blocked_records } = this.preview();
    return blocked_records ?? blocked.filter((item) => item.revert_reason !== 'approval_required');
  });
  readonly total = computed(() => {
    const tally = this.tally();
    if (tally) return tally.total;
    const { blocked_total, approval } = this.preview();
    return Math.max(this.listed().length, blocked_total - (approval?.required ?? 0));
  });
  readonly lines = computed(() =>
    this.listed().slice(0, this.all() && !this.inFile() ? undefined : FIRST_BLOCKED).map((item) => ({
      place: [item.file_name, item.locator, item.label].filter(Boolean).join(' · '),
      reason: item.message ?? importRevertReasonText(item.revert_reason, item.effect_kind),
    })),
  );
  /** Listed by the server and not painted yet; it only sends the first ones. */
  readonly hidden = computed(() => this.listed().length - this.lines().length);
  readonly unlisted = computed(() => this.total() - this.lines().length);
}
