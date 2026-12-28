import { ChangeDetectionStrategy, Component, computed, effect, inject, input, untracked } from '@angular/core';
import { Router } from '@angular/router';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import {
  IMPORT_PERMISSIONS,
  type ImportRunView,
  type ImportTargetKey,
  isImportTargetKey,
} from '../../../../../../shared/constants/imports-contract';
import { ImportProgressBarComponent } from '../../../settings/imports/components/import-progress-bar/import-progress-bar.component';
import { ImportStatusBadgeComponent } from '../../../settings/imports/components/import-status-badge/import-status-badge.component';
import { IMPORT_FAILURE_COPY, IMPORT_TARGET_LABELS } from '../../../settings/imports/constants/copy/common';
import { IMPORT_HANDOFF_REASON_ICONS, IMPORT_VEX_COPY } from '../../../settings/imports/constants/copy/vex';
import { IMPORTS_BASE_ROUTE } from '../../../settings/imports/constants/import-return';
import { IMPORT_TARGET_ICONS } from '../../../settings/imports/constants/import-target-icons';
import { ImportProgressSse } from '../../../settings/imports/services/import-progress.sse';
import { IMPORT_CLOSING_STATUSES, IMPORT_IN_FLIGHT_STATUSES } from '../../../settings/imports/state/import-run-screen';
import { ImportRunStore } from '../../../settings/imports/state/import-run.store';
import type { VexImportHandoffData, VexUiBlock } from '../../models/vex.models';

/** The only links the block opens: the ones of `buildImportHandoffUrl` on the server. */
const HANDOFF_URL = /^\/admin\/settings\/imports\/[\w%.-]+\?(?:context=[a-z_]+&)?from=vexi?(?:&conversation=(\d+))?$/;

/** What it says of a reading that was waiting; past that state it no longer holds. */
const AI_REASONS: readonly string[] = ['ai_consent', 'ai_unavailable'];

/** «Este análisis falló» would be false: what stopped was the load, or the check of the file. */
const OWN_FAILURE_TEXT: readonly string[] = ['apply_nothing_applied', 'upload_unverified'];

type Ended = 'failed' | 'cancelled' | 'expired';
const isEnded = (status: string): status is Ended => status === 'failed' || status === 'cancelled' || status === 'expired';

/**
 * `import_handoff` block (ODD §10.4, §14.9): why the load goes on in the
 * Importer, how many records, what the AI would cost and how it is going, with
 * the button that opens it. The block keeps the way to the import; the rest is
 * read live, so it says the same after closing the chat.
 *
 * It only navigates: it never calls a tool nor changes the import.
 */
@Component({
  selector: 'vendix-vex-block-import-handoff',
  standalone: true,
  imports: [ButtonComponent, IconComponent, ImportProgressBarComponent, ImportStatusBadgeComponent],
  providers: [ImportRunStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <section class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-4" [attr.aria-label]="copy.title">
      <header class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="m-0 flex items-center gap-2 text-sm font-semibold text-text-primary">
          <app-icon name="upload-cloud" [size]="16" aria-hidden="true" />
          {{ copy.title }}
        </h3>
        @if (state() === 'live' && view(); as run) {
          <app-import-status-badge [state]="run" />
        }
      </header>

      @switch (state()) {
        @case ('loading') {
          <div class="flex flex-col gap-2 motion-safe:animate-pulse" role="status" [attr.aria-label]="copy.loading">
            <div class="h-3 w-4/5 rounded-full bg-text-secondary/10"></div>
            <div class="h-3 w-3/5 rounded-full bg-text-secondary/10"></div>
            <div class="h-3 w-2/5 rounded-full bg-text-secondary/10"></div>
          </div>
        }
        @case ('no_access') {
          <p class="m-0 flex items-center gap-2 text-sm text-text-secondary">
            <app-icon name="lock" [size]="16" aria-hidden="true" />
            {{ copy.noAccess }}
          </p>
        }
        @case ('ended') {
          <p class="m-0 flex items-center gap-2 text-sm text-text-secondary">
            <app-icon name="clock" [size]="16" aria-hidden="true" />
            {{ endedText() }}
          </p>
          @if (data().from_attachment) {
            <p class="m-0 text-xs text-text-secondary">{{ copy.askAgain }}</p>
          }
        }
        @default {
          @if (state() === 'error') {
            <p class="m-0 text-sm text-text-secondary">{{ copy.networkError }}</p>
          }
          @if (reason(); as why) {
            <p class="m-0 flex items-start gap-2 text-sm text-text-primary">
              <app-icon [name]="why.icon" [size]="16" class="mt-0.5 shrink-0" aria-hidden="true" />
              <span>{{ why.text }}</span>
            </p>
          }
          @if (loaded(); as text) {
            <p class="m-0 text-sm text-text-primary">{{ text }}</p>
          }
          @if (modules().length > 0) {
            <ul class="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-sm text-text-secondary">
              @for (item of modules(); track item.target) {
                <li class="flex items-center gap-1.5">
                  <app-icon [name]="item.icon" [size]="14" aria-hidden="true" />
                  {{ item.text }}
                </li>
              }
            </ul>
          }
          @if (cost(); as lines) {
            <div class="flex flex-col gap-0.5 text-xs text-text-secondary">
              @for (line of lines; track $index) {
                <p class="m-0">{{ line }}</p>
              }
            </div>
          }
          @if (percent(); as value) {
            <app-import-progress-bar
              [percent]="value.percent"
              [valueText]="copy.progress(value.percent)"
              [label]="copy.progressLabel"
              [compact]="true"
            />
          }
        }
      }

      @if (action(); as button) {
        <div>
          <app-button variant="outline" size="sm" (clicked)="go()">
            <app-icon slot="icon" [name]="button.icon" [size]="14" />
            {{ button.label }}
          </app-button>
        </div>
      }
    </section>
  `,
})
export class VexBlockImportHandoffComponent {
  private readonly store = inject(ImportRunStore);
  private readonly sse = inject(ImportProgressSse);
  private readonly auth = inject(AuthFacade);
  private readonly router = inject(Router);

  readonly copy = IMPORT_VEX_COPY;
  readonly block = input.required<VexUiBlock>();

  readonly data = computed<VexImportHandoffData>(() => {
    const raw = this.block().data;
    const text = (key: string): string | null => {
      const value = raw[key];
      return typeof value === 'string' && value ? value : null;
    };
    return {
      public_id: text('public_id'),
      context: text('context'),
      reason: text('reason'),
      message: text('message'),
      url: text('url'),
      from_attachment: raw['from_attachment'] === true,
    };
  });

  private readonly allowed = computed(() => this.auth.isOwner() || this.auth.hasPermission(IMPORT_PERMISSIONS.use));
  readonly view = computed<ImportRunView | null>(() => {
    const view = this.store.view();
    return view && view.public_id === this.data().public_id ? view : null;
  });

  readonly state = computed<'loading' | 'no_access' | 'error' | 'new' | 'live' | 'ended'>(() => {
    if (!this.allowed()) return 'no_access';
    if (!this.data().public_id) return 'new';
    const view = this.view();
    if (view) return isEnded(view.status) ? 'ended' : 'live';
    const load = this.store.loadState();
    return load === 'not_found' ? 'no_access' : load === 'error' ? 'error' : 'loading';
  });

  readonly endedText = computed(() => {
    const view = this.view();
    if (view?.status === 'failed' && view.failure_code && OWN_FAILURE_TEXT.includes(view.failure_code)) {
      return IMPORT_FAILURE_COPY[view.failure_code].text;
    }
    return view && isEnded(view.status) ? this.copy.ended[view.status] : '';
  });

  /** Why it goes on there. What the import says now wins over what was true when the block was written. */
  readonly reason = computed<{ icon: string; text: string } | null>(() => {
    const { reason, message } = this.data();
    const say = (id: string, text: string) => ({ icon: IMPORT_HANDOFF_REASON_ICONS[id] ?? 'upload-cloud', text });
    const view = this.view();
    if (!view) return reason && message ? say(reason, message) : null;
    if (view.status !== 'needs_input' && view.status !== 'ready') return null;
    if (view.needs_input_reason === 'ai_consent' || view.needs_input_reason === 'ai_unavailable') {
      const now = view.needs_input_reason;
      if (reason === now && message) return say(now, message);
      return say(now, now === 'ai_consent' ? this.copy.aiConsent : this.copy.aiUnavailable);
    }
    if (reason && message && !AI_REASONS.includes(reason)) return say(reason, message);
    return view.tables.some((table) => table.extracted_by === 'ai') ? say('ai_review', this.copy.aiReview) : null;
  });

  /** «Productos 412 · Clientes 230»: rows it would load, while it has not loaded them. */
  readonly modules = computed(() => {
    const view = this.view();
    if (!view || IMPORT_CLOSING_STATUSES.includes(view.status)) return [];
    const rows = new Map<ImportTargetKey, number>();
    for (const table of view.tables) {
      if (!table.target || table.ignored_reason || table.deferred_kind || table.unsupported_kind) continue;
      const own = Math.max(0, table.counts.total - table.counts.excluded - table.counts.skip);
      rows.set(table.target, (rows.get(table.target) ?? 0) + own);
    }
    return [...rows]
      .filter(([, count]) => count > 0)
      .map(([target, count]) => ({
        target,
        icon: IMPORT_TARGET_ICONS[target],
        text: this.copy.module(IMPORT_TARGET_LABELS[target], count),
      }));
  });

  /** Only while the AI waits for a yes; with a plan without AI no figure is shown (D20). */
  readonly cost = computed<string[] | null>(() => {
    const view = this.view();
    const consent = view?.ai_consent;
    if (!view?.ai_plan_enabled || view.needs_input_reason !== 'ai_consent' || !consent) return null;
    const { tokens_with_margin, plan_month_percent, by_source } = consent.estimate;
    const pages = by_source.reduce((n, source) => n + source.pages.length, 0);
    return [
      ...(consent.percent_of_available === null ? [] : [this.copy.cost(pages, consent.percent_of_available)]),
      [
        this.copy.estimate(tokens_with_margin),
        ...(plan_month_percent === null ? [] : [this.copy.planMonth(plan_month_percent)]),
      ].join(' · '),
      ...(consent.provider_note ? [consent.provider_note] : []),
    ];
  });

  readonly percent = computed(() => {
    const progress = this.store.progress();
    return this.view()?.status === 'applying' ? { percent: progress?.status === 'applying' ? progress.percent : 0 } : null;
  });

  readonly loaded = computed<string | null>(() => {
    const view = this.view();
    if (!view) return null;
    const { created, updated } = view.counters;
    if (view.status === 'completed') return this.copy.completed(created, updated);
    return view.status === 'partial' ? this.copy.loadedInPart(created, updated) : null;
  });

  private readonly link = computed(() => HANDOFF_URL.exec(this.data().url ?? ''));

  readonly action = computed<{ label: string; icon: string } | null>(() => {
    const state = this.state();
    if (state === 'loading' || state === 'no_access') return null;
    if (state === 'ended') return { label: this.copy.uploadAgain, icon: 'upload-cloud' };
    if (!this.link()) return null;
    const view = this.view();
    const label =
      view && IMPORT_CLOSING_STATUSES.includes(view.status)
        ? this.copy.see
        : view?.needs_input_reason === 'ai_consent'
          ? this.copy.openToRead
          : this.copy.open;
    return { label, icon: 'external-link' };
  });

  /** Waiting for the person: the store of the importer only follows it while the server works. */
  private readonly waiting = computed(() => {
    const view = this.view();
    const waits = view && !IMPORT_CLOSING_STATUSES.includes(view.status) && !IMPORT_IN_FLIGHT_STATUSES.includes(view.status);
    return waits && view.actor?.is_me !== false ? view.public_id : null;
  });

  constructor() {
    effect(() => {
      const id = this.allowed() ? this.data().public_id : null;
      if (id) untracked(() => void this.store.load(id));
    });
    effect((onCleanup) => {
      const id = this.waiting();
      if (!id) return;
      // The person goes on in another tab, or by voice: the block moves with it.
      const following = this.sse.watch(id).subscribe((signal) => {
        if (signal.kind !== 'error') void this.store.refresh();
      });
      onCleanup(() => following.unsubscribe());
    });
  }

  go(): void {
    if (this.state() !== 'ended') {
      void this.router.navigateByUrl(this.data().url as string);
      return;
    }
    const context = this.data().context;
    void this.router.navigate([IMPORTS_BASE_ROUTE, 'new'], {
      queryParams: {
        context: isImportTargetKey(context) ? context : undefined,
        from: 'vex',
        conversation: this.link()?.[1],
      },
    });
  }
}
