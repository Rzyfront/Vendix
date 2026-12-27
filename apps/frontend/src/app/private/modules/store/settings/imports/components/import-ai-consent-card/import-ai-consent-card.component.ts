import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';

import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import type { ImportAiRange, ImportRunView } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_AI_COPY } from '../../constants/copy/analyze';
import { IMPORT_ACTION_LABELS } from '../../constants/copy/common';
import {
  type ImportAiButton,
  type ImportAiFile,
  aiFilesOf,
  aiLimitOver,
  aiRangesOf,
  countPages,
  firstPages,
  importWhen,
} from '../../pages/run/analyze/analyze-ai-model';
import type { ImportAiReadAnswer } from '../../services/analyze.api';
import { ImportPageRangePickerComponent } from '../import-page-range-picker/import-page-range-picker.component';

export type ImportAiConsentRun = Pick<
  ImportRunView,
  'sources' | 'ai_consent' | 'available_actions' | 'ai_plan_enabled'
>;

/**
 * Permission to read with AI (ODD §14.4, §8.4; SP8, D14): what needs AI, how
 * much of the balance it uses and what the person can do. It only paints the
 * actions the server offers and never reads by itself; `provider_note` goes
 * exactly as the server wrote it.
 */
@Component({
  selector: 'app-import-ai-consent-card',
  standalone: true,
  imports: [ButtonComponent, IconComponent, ImportPageRangePickerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <section class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-4" [attr.aria-labelledby]="titleId">
      <h2
        [id]="titleId"
        tabindex="-1"
        data-ai-heading
        class="flex items-start gap-2 text-base font-bold text-text-primary focus:outline-none"
      >
        <app-icon name="sparkles" [size]="18" class="mt-0.5 shrink-0" aria-hidden="true" />
        <span>{{ title() }}</span>
      </h2>
      <p class="break-words text-sm text-text-secondary" data-testid="files">{{ fileList() }}</p>

      <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm text-text-primary" data-testid="balance">
        <p>{{ balanceText() }}</p>
        @if (enough()) {
          <p class="flex items-center gap-1.5 font-medium">
            <app-icon name="check-circle" [size]="16" class="text-success" aria-hidden="true" />
            {{ copy.enough }}
          </p>
        }
      </div>
      @if (draftEnds()) {
        <p class="text-sm text-text-primary">{{ copy.pausedDraftEnds }}</p>
      }
      @if (laterNote(); as note) {
        <p class="text-sm text-text-primary">{{ note }}</p>
      }
      @if (run().ai_consent?.provider_note; as note) {
        <p class="text-sm text-text-secondary" data-testid="provider-note">{{ note }}</p>
      }
      @if (run().ai_consent?.deferred_note; as note) {
        <p class="text-sm text-text-secondary" data-testid="deferred-note">{{ note }}</p>
      }
      @if (offers('skip_ai')) {
        <p class="text-sm text-text-secondary">{{ copy.withoutAi }}</p>
      }

      @if (buttons().length > 0) {
        <div class="flex flex-col-reverse gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end">
          @if (blockedReason(); as reason) {
            <div class="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-2">
              <span class="text-xs text-text-secondary" data-testid="limit">{{ reason }}</span>
              <app-button variant="outline" size="sm" [fullWidth]="true" [disabled]="true">
                <app-icon slot="icon" name="sparkles" [size]="14" />
                {{ labels.read_all }}
              </app-button>
            </div>
          }
          @for (button of buttons(); track button.id + button.label) {
            <app-button
              [variant]="button.variant"
              size="sm"
              [fullWidth]="true"
              class="w-full sm:w-auto"
              [loading]="busy() && pressed() === button.label"
              (clicked)="press(button)"
            >
              <app-icon slot="icon" [name]="button.icon" [size]="14" />
              {{ button.label }}
            </app-button>
          }
        </div>
      }
    </section>

    @if (offers('read_range')) {
      <app-import-page-range-picker
        [(isOpen)]="picking"
        [files]="files()"
        [suggested]="suggested()"
        [consent]="run().ai_consent"
        (confirmed)="readRanges($event)"
      />
    }
  `,
})
export class ImportAiConsentCardComponent {
  private readonly settings = inject(StoreSettingsFacade);

  readonly run = input.required<ImportAiConsentRun>();
  /** An answer is being saved. */
  readonly busy = input(false);
  readonly answered = output<ImportAiReadAnswer>();
  readonly topup = output<void>();

  readonly copy = IMPORT_AI_COPY;
  readonly labels = IMPORT_ACTION_LABELS;
  readonly titleId = `import-ai-consent-${nextId++}`;
  readonly picking = signal(false);
  readonly pressed = signal<string | null>(null);

  readonly files = computed(() => aiFilesOf(this.run()));
  private readonly consent = computed(() => this.run().ai_consent);
  private readonly fits = computed(() => {
    const consent = this.consent();
    if (!consent || consent.available_state === 'unknown') return true;
    return (consent.available ?? 0) >= consent.estimate.tokens_with_margin;
  });
  private readonly overLimit = computed(() => aiLimitOver(this.files()));
  /** The first pages that fit the balance and the per-import limits: «Leer 22 páginas». */
  readonly suggested = computed<ImportAiFile[]>(() =>
    firstPages(this.files(), this.consent()?.read_range_pages ?? Number.POSITIVE_INFINITY),
  );

  readonly title = computed(() => {
    const files = this.files();
    const count = countPages(files);
    if (files.length > 0 && files.every((file) => file.kind === 'image')) return this.copy.needPhotos(count);
    if (files.length > 0 && files.every((file) => file.kind === 'text')) return this.copy.needText;
    return this.copy.needPages(count);
  });

  readonly fileList = computed(() =>
    this.files()
      .map((file) => {
        if (file.kind === 'pdf') return this.copy.filePages(file.name, file.pages.length);
        return file.kind === 'image' ? this.copy.filePhoto(file.name) : file.name;
      })
      .join(' · '),
  );

  readonly enough = computed(() => this.consent()?.available_state === 'ok' && this.fits());

  readonly balanceText = computed(() => {
    const consent = this.consent();
    if (!consent) return this.copy.estimateUnknown;
    if (consent.available_state === 'unknown') return this.copy.balanceUnknown;
    if (consent.available_state === 'exhausted') {
      // The plan lost its AI while waiting: no balance will come back (D20).
      if (!this.run().ai_plan_enabled) return this.copy.pausedNoPlan;
      return this.copy.exhausted(importWhen(consent.resets_at, this.settings.timezone()));
    }
    if (this.fits()) return consent.percent_of_available === null ? '' : this.copy.uses(consent.percent_of_available);
    const readable = countPages(this.suggested());
    return this.offers('read_range') && readable > 0 ? this.copy.notEnough(readable) : this.copy.notEnoughForAny;
  });

  /** The balance comes back after the draft is gone: waiting is not an option. */
  readonly draftEnds = computed(() => {
    const consent = this.consent();
    return (
      consent?.available_state === 'exhausted' &&
      !!consent.resets_at &&
      this.offers('buy_topup') &&
      !this.offers('read_at_reset')
    );
  });

  /** «Leer con IA», shown but blocked by the limit of pages per import. */
  readonly blockedReason = computed(() =>
    this.fits() && this.offers('read_range') && !this.offers('read_all') ? this.overLimit() : null,
  );

  readonly laterNote = computed(() =>
    this.offers('read_at_reset') && this.overLimit() ? this.copy.firstOnly(countPages(firstPages(this.files()))) : null,
  );

  /** In reading order, the solid one last (first on a phone). */
  readonly buttons = computed<ImportAiButton[]>(() => {
    const out: ImportAiButton[] = [];
    const readable = countPages(this.suggested());
    const choose: ImportAiButton = {
      id: 'read_range',
      label: this.labels.read_range,
      icon: 'list-checks',
      variant: 'outline',
    };
    let solid: ImportAiButton | null = null;
    if (this.offers('read_all')) {
      solid = { id: 'read_all', label: this.labels.read_all, icon: 'sparkles', variant: 'ai' };
    } else if (this.offers('read_at_reset')) {
      solid = { id: 'read_at_reset', label: this.labels.read_at_reset, icon: 'clock', variant: 'ai' };
    } else if (this.offers('read_range') && this.fits()) {
      solid = { ...choose, variant: 'primary' };
    } else if (this.offers('read_range') && readable > 0) {
      solid = { id: 'read_all', label: this.copy.readPages(readable), icon: 'sparkles', variant: 'ai' };
    } else if (this.offers('buy_topup')) {
      solid = { id: 'buy_topup', label: this.labels.buy_topup, icon: 'plus', variant: 'primary' };
    }
    if (this.offers('read_range') && solid?.id !== 'read_range') out.push(choose);
    if (this.offers('buy_topup') && solid?.id !== 'buy_topup') {
      out.push({ id: 'buy_topup', label: this.labels.buy_topup, icon: 'plus', variant: 'outline' });
    }
    if (this.offers('skip_ai')) {
      out.push({ id: 'skip_ai', label: this.labels.skip_ai, icon: 'skip-forward', variant: 'outline' });
    }
    if (solid) out.push(solid);
    return out;
  });

  offers(action: ImportAiButton['id']): boolean {
    return this.run().available_actions.includes(action);
  }

  press(button: ImportAiButton): void {
    if (this.busy()) return;
    this.pressed.set(button.label);
    switch (button.id) {
      case 'read_range':
        this.picking.set(true);
        break;
      case 'buy_topup':
        this.topup.emit();
        break;
      case 'skip_ai':
        this.answered.emit({ mode: 'skip' });
        break;
      case 'read_at_reset':
        this.answered.emit(
          this.overLimit()
            ? { mode: 'range', ranges: aiRangesOf(firstPages(this.files())), at_reset: true }
            : { mode: 'all', at_reset: true },
        );
        break;
      default:
        // «Leer con IA», or «Leer 22 páginas» when only the first ones fit.
        if (this.offers('read_all')) this.answered.emit({ mode: 'all' });
        else this.readRanges(aiRangesOf(this.suggested()));
    }
  }

  readRanges(ranges: ImportAiRange[]): void {
    this.answered.emit({ mode: 'range', ranges });
  }
}

let nextId = 0;
