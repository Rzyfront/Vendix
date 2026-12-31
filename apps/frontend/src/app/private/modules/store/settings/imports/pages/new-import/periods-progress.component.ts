import { ChangeDetectionStrategy, Component, computed, effect, inject } from '@angular/core';
import { RouterLink } from '@angular/router';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { ExpandableCardComponent } from '../../../../../../../shared/components/expandable-card/expandable-card.component';
import type { ImportRunStatus } from '../../../../../../../shared/constants/imports-contract';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { ImportProgressBarComponent } from '../../components/import-progress-bar/import-progress-bar.component';
import { importThousands } from '../../constants/copy/common';
import { IMPORT_LARGE_COPY } from '../../constants/copy/large-files';
import { IMPORTS_BASE_ROUTE } from '../../constants/import-return';
import { ImportRunStore } from '../../state/import-run.store';
import { isForeignImport } from '../../state/import-run-screen';

/** The other parts have no events of their own on this screen. */
export const IMPORT_PERIODS_REFRESH_MS = 10_000;
const LOADED: readonly ImportRunStatus[] = ['completed', 'reverted', 'partially_reverted'];
/** Nothing to open in them: «Continuar» makes them again or goes past them. */
const RESUMED: readonly ImportRunStatus[] = ['uploaded', 'failed', 'expired', 'cancelled', 'reverted', 'partially_reverted'];

/**
 * One progress for all the parts of a book of several years (ODD §18.2,
 * u6-12): where it goes, where it stopped and «Continuar», from any of them.
 */
@Component({
  selector: 'app-import-periods-progress',
  standalone: true,
  imports: [ButtonComponent, ExpandableCardComponent, ImportProgressBarComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (state(); as all) {
      <section class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-4" aria-labelledby="import-periods-title">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="min-w-0">
            <h2 id="import-periods-title" class="text-sm font-semibold text-text-primary">{{ copy.title }}</h2>
            <p class="text-sm text-text-secondary" role="status" data-testid="periods-state">{{ all.text }}</p>
            @if (!all.started) {
              <p class="mt-1 text-xs text-text-secondary">{{ copy.answers }}</p>
            }
          </div>
          @if (all.waits; as part) {
            @if (part.resumes) {
              @if (canEdit()) {
                <app-button variant="outline" size="sm" [loading]="store.busy() === 'resume'" (clicked)="store.resumePeriods()">{{
                  copy.resume
                }}</app-button>
              }
            } @else if (part.public_id !== store.view()?.public_id) {
              <a
                class="text-sm font-semibold text-primary-on-tint underline underline-offset-2"
                [routerLink]="[baseRoute, part.public_id]"
                [queryParams]="{ return: store.returnTo() ?? undefined }"
                data-testid="periods-open"
                >{{ copy.open(part.part) }}</a
              >
            }
          }
        </div>
        @if (all.started) {
          <app-import-progress-bar [percent]="all.percent" [valueText]="all.rows" [label]="copy.title" />
          <p class="text-xs text-text-secondary">{{ all.rows }}</p>
        }
        <app-expandable-card>
          <span slot="header" class="text-sm font-semibold text-text-primary">{{ copy.detail }}</span>
          <div class="flex flex-col gap-4 p-4">
            <ul class="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
              @for (part of all.parts; track part.part) {
                <li class="flex justify-between gap-3" [attr.data-part]="part.part">
                  <span class="min-w-0 truncate text-text-primary">{{ part.part }}. {{ part.period }}</span>
                  <span class="shrink-0 text-text-secondary">{{ part.state }}</span>
                </li>
              }
            </ul>
            <div class="overflow-x-auto">
              <table class="w-full text-right text-sm">
                <caption class="mb-1 text-left text-xs font-semibold text-text-secondary">{{ copy.years }}</caption>
                <thead class="text-xs text-text-secondary">
                  <tr>
                    <th scope="col" class="py-1 text-left font-semibold">{{ copy.year }}</th>
                    <th scope="col" class="px-3 py-1 font-semibold">{{ copy.lines }}</th>
                    <th scope="col" class="px-3 py-1 font-semibold">{{ copy.debit }}</th>
                    <th scope="col" class="py-1 font-semibold">{{ copy.credit }}</th>
                  </tr>
                </thead>
                <tbody class="text-text-primary">
                  @for (year of all.years; track year.year) {
                    <tr class="border-t border-border">
                      <th scope="row" class="py-1 text-left font-semibold">{{ year.year }}</th>
                      <td class="px-3 py-1">{{ year.rows }}</td>
                      <td class="whitespace-nowrap px-3 py-1">{{ year.debit }}</td>
                      <td class="whitespace-nowrap py-1">{{ year.credit }}</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          </div>
        </app-expandable-card>
      </section>
    }
  `,
})
export class ImportPeriodsProgressComponent {
  readonly store = inject(ImportRunStore);
  private readonly currency = inject(CurrencyFormatService);
  readonly copy = IMPORT_LARGE_COPY;
  readonly baseRoute = IMPORTS_BASE_ROUTE;

  readonly canEdit = computed(() => {
    const view = this.store.view();
    return !!view && !isForeignImport(view);
  });

  readonly state = computed(() => {
    const view = this.store.view();
    const split = view?.split;
    const periods = split?.periods;
    if (!view || !split || !periods) return null;
    const byPart = new Map([...split.siblings, { public_id: view.public_id, part: split.part, status: view.status, left_out: split.left_out }].map((run) => [run.part, run]));
    const loaded = (part: number): boolean => LOADED.includes(byPart.get(part)?.status ?? 'uploaded');
    // Past a part the person left out, the ones after it say that it goes on.
    const out = (part: number): boolean => !loaded(part) && (byPart.get(part)?.status === 'cancelled' || !!byPart.get(part)?.left_out);
    const missing = periods.parts.filter(({ part }) => out(part)).length;
    const next = periods.parts.find(({ part }) => !loaded(part) && !out(part)) ?? null;
    const stopped = periods.stopped_at ?? null;
    const total = periods.total.rows;
    const rows = periods.parts.reduce((sum, part) => sum + (loaded(part.part) ? part.rows : 0), 0);
    const waiting = stopped === null ? undefined : byPart.get(stopped);
    // Loaded by half and past its time: on its own page nothing else is left to do with it.
    const past = view.status === 'partial' && !(view.can_continue_until && Date.parse(view.can_continue_until) > Date.now());
    const parts = periods.parts.map((part) => {
      const status = this.copy.status;
      const state = part.part === stopped
        ? status.stopped
        : loaded(part.part)
          ? status.done
          : !periods.started
            ? status.waiting
            : out(part.part)
              ? byPart.get(part.part)?.status === 'partial' ? status.half : status.out
              : part.part === next?.part && stopped === null
                ? status.running
                : status.waiting;
      return { part: part.part, period: this.copy.period(part.from, part.to), state };
    });
    let text: string = this.copy.before(split.total);
    if (stopped !== null) text = this.copy.stopped(stopped, split.total);
    else if (periods.started) text = next ? this.copy.running(next.part, split.total) : missing ? this.copy.doneWithout(missing) : this.copy.done;
    return {
      started: periods.started,
      running: periods.started && stopped === null && !!next,
      text,
      percent: total ? (rows / total) * 100 : 0,
      rows: this.copy.rows(importThousands(rows), importThousands(total)),
      waits: waiting ? { ...waiting, resumes: RESUMED.includes(waiting.status) || (past && waiting.public_id === view.public_id) } : null,
      parts,
      years: periods.years.map((year) => ({
        year: year.year ?? this.copy.noDate,
        rows: importThousands(year.rows),
        debit: this.currency.format(Number(year.debit), 2),
        credit: this.currency.format(Number(year.credit), 2),
      })),
    };
  });

  private readonly running = computed(() => this.state()?.running ?? false);

  constructor() {
    effect((onCleanup) => {
      if (!this.running()) return;
      const timer = setInterval(() => void this.store.refresh(), IMPORT_PERIODS_REFRESH_MS);
      onCleanup(() => clearInterval(timer));
    });
  }
}
