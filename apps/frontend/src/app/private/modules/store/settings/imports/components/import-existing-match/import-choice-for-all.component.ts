import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';

import type { ImportRowChoice } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import type { ImportExistingGroup, ImportReviewTable } from '../../services/review.api';
import { importGroupChoices } from '../../pages/run/review/review-model';
import { importGroupOptions } from './existing-choice';
import { ImportChoicePillsComponent } from './import-choice-pills.component';

export interface ImportChoiceForAll {
  match: ImportExistingGroup;
  choice: ImportRowChoice;
}

const GROUPS: readonly ImportExistingGroup[] = ['existing', 'possible', 'other_store'];

/**
 * «Para todos los repetidos» (ODD §18.4.3). Each group is chosen apart, with
 * how many it has: the ones that only share a name may be somebody else, so
 * what is chosen for the known ones never reaches them.
 */
@Component({
  selector: 'app-import-choice-for-all',
  standalone: true,
  imports: [ImportChoicePillsComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (groups().length > 0) {
      <section
        class="mb-3 flex flex-col gap-3 rounded-2xl border border-border bg-surface p-3 md:p-4"
        aria-labelledby="import-choice-all"
      >
        <div>
          <h2 id="import-choice-all" class="text-sm font-semibold text-text-primary">{{ copy.allTitle }}</h2>
          <p class="text-xs text-text-secondary">{{ copy.allHelp }}</p>
        </div>
        @for (group of groups(); track group.key) {
          <div class="flex flex-col gap-1" [attr.data-group]="group.key">
            <p class="text-xs font-semibold text-text-primary" [id]="'import-choice-' + group.key">{{ group.title }}</p>
            <app-import-choice-pills
              [choices]="group.choices"
              [value]="group.value"
              [labelledby]="'import-choice-all import-choice-' + group.key"
              [otherStore]="group.key === 'other_store'"
              [busy]="busy()"
              (chosen)="chosen.emit({ match: group.key, choice: $event })"
            />
            <p class="text-xs text-text-secondary" data-testid="choice-now">{{ group.now }}</p>
          </div>
        }
      </section>
    }
  `,
})
export class ImportChoiceForAllComponent {
  readonly table = input.required<ImportReviewTable>();
  readonly busy = input(false);
  readonly chosen = output<ImportChoiceForAll>();

  readonly copy = IMPORT_REVIEW_COPY.choice;

  readonly groups = computed(() => {
    const { existing } = this.table();
    return GROUPS.filter((key) => (existing?.[key] ?? 0) > 0).map((key) => {
      const total = existing?.[key] ?? 0;
      const now = importGroupChoices(existing, key);
      const pending = total - now.update - now.replace - now.create_separate - now.keep;
      const choices = importGroupOptions(key);
      return {
        key,
        title: this.copy.groups[key](total),
        choices,
        // Marked only when it is true of every row of the group.
        value: choices.find((choice) => now[choice] === total) ?? null,
        now: this.copy.now({ ...now, pending }, key === 'other_store'),
      };
    });
  });
}
