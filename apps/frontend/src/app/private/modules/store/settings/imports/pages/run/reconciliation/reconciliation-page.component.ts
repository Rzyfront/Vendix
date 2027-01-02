import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { map } from 'rxjs';

import { AuthFacade } from '../../../../../../../../core/store/auth/auth.facade';
import { AlertBannerComponent } from '../../../../../../../../shared/components/alert-banner/alert-banner.component';
import { BadgeComponent, type BadgeVariant } from '../../../../../../../../shared/components/badge/badge.component';
import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { EmptyStateComponent } from '../../../../../../../../shared/components/empty-state/empty-state.component';
import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import { IMPORT_PERMISSIONS, IMPORT_ROW_OUTCOMES, type ImportRowOutcome } from '../../../../../../../../shared/constants/imports-contract';
import { downloadBlob } from '../../../../../../../../shared/utils/download-blob.util';
import { ImportVexComponent, type ImportVexPose } from '../../../components/import-vex/import-vex.component';
import { IMPORT_APPLY_COPY } from '../../../constants/copy/apply';
import { IMPORTS_ARCHIVE_ROUTE, IMPORTS_BASE_ROUTE } from '../../../constants/import-return';
import {
  ImportReconciliationApi,
  type ReconciliationFormat,
  type ReconciliationLine,
  type ReconciliationReport,
  type ReconciliationStatus,
} from '../../../services/reconciliation.api';
import { ImportRunStore } from '../../../state/import-run.store';
import { archiveErrorText } from '../../archive/archive-error';
import { ApplyRevertComponent } from '../apply/apply-revert.component';
import { ReconciliationImportsModalComponent } from './reconciliation-imports-modal.component';
import { ReconciliationRowsModalComponent } from './reconciliation-rows-modal.component';
import { ReconciliationTotalModalComponent } from './reconciliation-total-modal.component';
import { IMPORT_RECONCILIATION_COPY } from './reconciliation.copy';

const BADGES: Readonly<Record<ReconciliationStatus, { variant: BadgeVariant; icon: string }>> = {
  match: { variant: 'success', icon: 'check' },
  review: { variant: 'error', icon: 'alert-triangle' },
  no_data: { variant: 'neutral', icon: 'info' },
};

/** Results of a row that is in Vendix. */
const IN_VENDIX: readonly ImportRowOutcome[] = ['created', 'updated', 'unchanged', 'existing'];

/**
 * «Tu negocio ya está en Vendix» (ODD §18.2, S26b; u6-13): each total of the
 * previous system next to the one of Vendix, what is missing and why. Nothing
 * is worked out here: the figures and their texts are the ones of the PDF.
 */
@Component({
  selector: 'app-import-reconciliation-page',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ApplyRevertComponent,
    BadgeComponent,
    ButtonComponent,
    EmptyStateComponent,
    IconComponent,
    ImportVexComponent,
    ReconciliationImportsModalComponent,
    ReconciliationRowsModalComponent,
    ReconciliationTotalModalComponent,
    RouterLink,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (problem()) {
      <h1 tabindex="-1" class="sr-only">{{ copy.errorTitle }}</h1>
      <div class="mx-auto max-w-2xl rounded-2xl border border-border bg-surface">
        <app-empty-state mode="error" [title]="copy.errorTitle" [description]="problem()" (retry)="reload()" />
      </div>
    } @else if (report(); as shown) {
      <div class="grid gap-3 md:gap-4 xl:grid-cols-4 xl:items-start">
        <div class="flex min-w-0 flex-col gap-3 md:gap-4 xl:col-span-3">
          <section class="overflow-hidden rounded-2xl border border-border bg-surface">
            <div class="flex flex-col gap-1 p-4 md:px-6 md:pb-4 md:pt-6">
              <h1 tabindex="-1" class="text-xl font-bold tracking-tight text-text-primary focus:outline-none md:text-2xl">{{ title() }}</h1>
              <p class="text-sm text-text-secondary" data-testid="subtitle">{{ shown.lines.length > 0 ? shown.subtitle : copy.empty }}</p>
            </div>

            @if (shown.lines.length > 0) {
              <div role="table" [attr.aria-label]="title()">
                <div
                  role="row"
                  class="hidden bg-text-secondary/5 px-6 py-2.5 text-xs font-semibold text-text-secondary md:grid md:grid-cols-12 md:gap-3"
                >
                  <span role="columnheader" class="col-span-4">{{ copy.concept }}</span>
                  <span role="columnheader" class="col-span-2 text-right">{{ copy.origin }}</span>
                  <span role="columnheader" class="col-span-2 text-right">{{ copy.vendix }}</span>
                  <span role="columnheader" class="col-span-2 text-right">{{ copy.difference }}</span>
                  <span role="columnheader" class="col-span-2 text-right">{{ copy.status }}</span>
                </div>
                @for (line of shown.lines; track line.key) {
                  <div
                    role="row"
                    class="grid gap-2 border-t border-border px-4 py-3 md:grid-cols-12 md:items-center md:gap-3 md:px-6 md:py-4"
                    [class.bg-error/5]="line.status === 'review'"
                    [attr.data-line]="line.key"
                    [attr.data-status]="line.status"
                  >
                    <div role="rowheader" class="flex min-w-0 flex-col gap-1 md:col-span-4">
                      <span class="font-semibold text-text-primary">{{ line.label }}</span>
                      @if (line.headline) {
                        <span class="break-words text-xs text-error" data-testid="headline">{{ line.headline }}</span>
                      }
                      @if (line.reasons.length > 1) {
                        <ul class="text-xs text-text-secondary">
                          @for (reason of line.reasons; track $index) {
                            <li>{{ copy.rows(reason.rows) }} · {{ reason.text }}</li>
                          }
                        </ul>
                      }
                      @for (note of notesOf(line); track note) {
                        <span class="break-words text-xs text-text-secondary" data-testid="note">{{ note }}</span>
                      }
                      <span class="flex flex-wrap gap-x-4 empty:hidden">
                        @if (missing(line)) {
                          <button type="button" [class]="linkClass" [attr.aria-label]="copy.seeRowsFor(line.label)" (click)="rowsOf.set(line.key)">
                            {{ copy.seeRows }}
                          </button>
                        }
                        @if (shown.can_edit) {
                          <button
                            type="button"
                            data-testid="write-total"
                            [class]="linkClass"
                            [attr.aria-label]="hasTotal(line) ? copy.changeFor(line.label) : copy.writeFor(line.label)"
                            (click)="writing.set(line.key)"
                          >
                            {{ hasTotal(line) ? copy.change : copy.write }}
                          </button>
                        }
                      </span>
                    </div>
                    @for (figure of figuresOf(line); track figure.label) {
                      <div
                        role="cell"
                        class="min-w-0 items-baseline justify-between gap-3 md:col-span-2 md:block md:text-right"
                        [class]="figure.text ? 'flex' : 'hidden'"
                        [attr.data-figure]="figure.id"
                      >
                        <span class="text-xs text-text-secondary md:hidden">{{ figure.label }}</span>
                        <span class="break-words text-sm tabular-nums md:text-base" [class]="figure.css">{{ figure.text }}</span>
                      </div>
                    }
                    <div role="cell" class="flex items-center justify-between gap-3 md:col-span-2 md:justify-end">
                      <span class="text-xs text-text-secondary md:hidden">{{ copy.status }}</span>
                      <app-badge [variant]="badges[line.status].variant" size="sm">
                        <span class="inline-flex items-center gap-1 font-semibold">
                          <app-icon [name]="badges[line.status].icon" [size]="12" aria-hidden="true" />
                          {{ line.status_text }}
                        </span>
                      </app-badge>
                    </div>
                  </div>
                }
              </div>
            }

            <div class="flex flex-col gap-2 border-t border-border p-4 md:px-6">
              <p class="text-xs text-text-secondary">{{ copy.whenLoaded }}</p>
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-sm font-semibold text-text-primary">{{ copy.download }}</span>
                @for (format of formats; track format) {
                  <app-button
                    variant="outline"
                    size="sm"
                    [ariaLabel]="copy.download + ': ' + copy[format]"
                    [loading]="downloading() === format"
                    (clicked)="download(format)"
                  >
                    <app-icon slot="icon" [name]="format === 'pdf' ? 'file-text' : 'file-spreadsheet'" [size]="14" />
                    {{ copy[format] }}
                  </app-button>
                }
              </div>
            </div>
          </section>

          @for (notice of shown.notices; track notice) {
            <app-alert-banner tone="token" variant="warning" icon="alert-triangle" data-testid="notice">{{ notice }}</app-alert-banner>
          }

          <section class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-4 md:px-6" data-testid="count">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h2 class="text-base font-bold text-text-primary">{{ copy.importsTitle }}</h2>
              @if (shown.can_edit) {
                <app-button variant="outline" size="sm" data-testid="group" (clicked)="grouping.set(true)">
                  <app-icon slot="icon" name="layers" [size]="14" />
                  {{ copy.group }}
                </app-button>
              }
            </div>
            @for (run of shown.imports; track run.public_id) {
              <div class="flex flex-col gap-2 text-sm" [attr.data-import]="run.public_id">
                <a class="w-fit break-words font-semibold text-text-primary underline" [routerLink]="[baseRoute, run.public_id]"
                  >{{ copy.importName(run.number) }} · {{ run.file_names.join(', ') }}</a
                >
                <ul class="flex flex-col gap-1.5">
                  @for (table of run.tables; track $index) {
                    <li class="flex flex-col">
                      <span class="font-medium text-text-primary">{{ placeOf(table) }}</span>
                      <span class="text-text-secondary">{{ countOf(table) }}</span>
                    </li>
                  }
                </ul>
              </div>
            }
          </section>

          @if (shown.consult.length > 0) {
            <section class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-4 md:px-6" data-testid="consult">
              <h2 class="text-base font-bold text-text-primary">{{ copy.consultTitle }}</h2>
              <ul class="flex flex-col divide-y divide-border text-sm">
                @for (group of shown.consult; track $index) {
                  <li class="flex flex-col py-2">
                    <span class="font-medium text-text-primary"
                      >{{ copy.importName(group.import_number) }} · {{ group.label }} · {{ copy.rows(group.rows) }}</span
                    >
                    <span class="break-words text-text-secondary">{{ group.file_name }}</span>
                    <span class="text-text-primary">{{ group.reason }}</span>
                  </li>
                }
              </ul>
            </section>
          }
        </div>

        <aside class="flex min-w-0 flex-col gap-3 md:gap-4">
          <div class="hidden items-center justify-center rounded-2xl bg-primary/10 py-6 xl:flex">
            <app-import-vex [pose]="vexPose()" class="h-56" />
          </div>
          @if (pending().length > 0) {
            <app-button variant="primary" data-testid="solve" [fullWidth]="true" (clicked)="rowsOf.set(pending()[0].key)">{{ solveText() }}</app-button>
          } @else if (unwritten(); as line) {
            <app-button variant="primary" data-testid="write-first" [fullWidth]="true" (clicked)="writing.set(line.key)">{{ copy.write }}</app-button>
          }
          @if (readsArchive()) {
            <app-button variant="outline" data-testid="archive" [fullWidth]="true" (clicked)="open(archiveRoute)">{{ copy.archive }}</app-button>
          }
          <app-button variant="outline" data-testid="back" [fullWidth]="true" (clicked)="open(baseRoute, publicId())">{{ copy.back }}</app-button>
          @if (run()) {
            <app-import-apply-revert />
          }
        </aside>
      </div>

      @if (rowsOf(); as key) {
        <app-import-reconciliation-rows-modal
          [publicId]="shown.public_id"
          [lines]="pending()"
          [selected]="key"
          [canEdit]="shown.can_edit"
          [canFix]="fixable()"
          (closed)="rowsOf.set(null)"
        />
      }
      @if (written(); as line) {
        <app-import-reconciliation-total-modal [publicId]="shown.public_id" [line]="line" (saved)="update($event)" (closed)="writing.set(null)" />
      }
      @if (grouping()) {
        <app-import-reconciliation-imports-modal [publicId]="shown.public_id" (saved)="update($event)" (closed)="grouping.set(false)" />
      }
    } @else {
      <div class="flex flex-col gap-3 motion-safe:animate-pulse" role="status" [attr.aria-label]="copy.loading">
        <div class="h-8 w-64 max-w-full rounded-xl bg-text-secondary/10"></div>
        <div class="h-96 rounded-2xl bg-text-secondary/10"></div>
      </div>
    }
  `,
})
export class ReconciliationPageComponent {
  private readonly api = inject(ImportReconciliationApi);
  private readonly auth = inject(AuthFacade);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly toast = inject(ToastService);
  private readonly store = inject(ImportRunStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  readonly copy = IMPORT_RECONCILIATION_COPY;
  readonly badges = BADGES;
  readonly formats: readonly ReconciliationFormat[] = ['pdf', 'xlsx'];
  readonly baseRoute = IMPORTS_BASE_ROUTE;
  readonly archiveRoute = IMPORTS_ARCHIVE_ROUTE;
  readonly linkClass =
    'min-h-8 rounded-md text-xs font-semibold text-primary-on-tint underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20';

  readonly publicId = toSignal(this.route.paramMap.pipe(map((params) => params.get('public_id') ?? '')), {
    initialValue: this.route.snapshot.paramMap.get('public_id') ?? '',
  });
  readonly report = signal<ReconciliationReport | null>(null);
  readonly problem = signal('');
  readonly downloading = signal<ReconciliationFormat | null>(null);
  readonly grouping = signal(false);
  /** Keys of the total being written and of the one whose rows are on screen. */
  readonly writing = signal<string | null>(null);
  readonly rowsOf = signal<string | null>(null);
  private readonly attempt = signal(0);

  /** The import itself: «Deshacer» works on it. */
  readonly run = computed(() => {
    const view = this.store.view();
    return view?.public_id === this.publicId() ? view : null;
  });
  readonly readsArchive = computed(() => this.auth.isOwner() || this.auth.hasPermission(IMPORT_PERMISSIONS.archive_read));
  /** Imports whose rows can be corrected. */
  readonly fixable = computed(() => (this.report()?.can_edit ? this.report()!.imports.filter((run) => run.can_fix).map((run) => run.public_id) : []));
  readonly pending = computed(() => (this.report()?.lines ?? []).filter((line) => this.missing(line)));
  readonly solveText = computed(() => {
    const lines = this.pending();
    const one = lines.length === 1 && lines[0].missing_rows === 1;
    // Only a row that failed can be corrected, by who made the import and while its preview is there.
    const solves = this.fixable().length > 0 && lines.some((line) => line.reasons.some((reason) => reason.outcome === 'error'));
    if (solves) return one ? this.copy.solveOne : this.copy.solveMany;
    return one ? this.copy.seeOne : this.copy.seeMany;
  });
  readonly hasLoadedRows = computed(() =>
    this.report()?.imports.some(({ outcomes }) => IN_VENDIX.some((outcome) => (outcomes[outcome] ?? 0) > 0)) ?? false,
  );
  readonly title = computed(() => {
    const shown = this.report();
    if (!shown) return this.copy.titleEmpty;
    if (shown.status === 'review') return this.copy.titleReview;
    if (shown.status === 'match' && this.hasLoadedRows()) return shown.not_loaded.length > 0 ? this.copy.titlePartial : this.copy.title;
    return this.copy.titleEmpty;
  });
  readonly vexPose = computed<ImportVexPose>(() => {
    const shown = this.report();
    if (shown?.status === 'match' && this.hasLoadedRows() && shown.not_loaded.length === 0) return 'done';
    if (shown?.status === 'review') return 'sorry';
    return 'hello';
  });
  /** First total that only the person can say. */
  readonly unwritten = computed(() => {
    const report = this.report();
    return report?.can_edit ? (report.lines.find((line) => line.status === 'no_data') ?? null) : null;
  });
  readonly written = computed(() => this.report()?.lines.find((line) => line.key === this.writing()) ?? null);

  constructor() {
    effect((onCleanup) => {
      const id = this.publicId();
      this.attempt();
      untracked(() => {
        this.report.set(null);
        this.problem.set('');
        void this.store.load(id);
      });
      const request = this.api.report(id).subscribe({
        next: (report) => {
          this.report.set(report);
          this.focusHeading();
        },
        error: async (error: unknown) => {
          this.problem.set(await archiveErrorText(error, this.copy.error));
          this.focusHeading();
        },
      });
      onCleanup(() => request.unsubscribe());
    });
    // Once it is being undone these are not its totals: its own screen follows it.
    effect(() => {
      if (this.run()?.status === 'reverting') untracked(() => this.open(IMPORTS_BASE_ROUTE, this.publicId()));
    });
  }

  /** «De todos los años» repeats the rows of each year, which list them. */
  missing(line: ReconciliationLine): boolean {
    return line.missing_rows > 0 && !line.key.endsWith(':all');
  }

  hasTotal(line: ReconciliationLine): boolean {
    return line.origin_from === 'person' || line.origin_from === 'file_total';
  }

  notesOf(line: ReconciliationLine): string[] {
    const from = this.copy.origins[line.origin_from ?? ''];
    return [...line.notes, ...(from ? [from] : [])];
  }

  figuresOf(line: ReconciliationLine): { id: string; label: string; text: string; css: string }[] {
    return [
      { id: 'origin', label: this.copy.origin, text: line.origin_text, css: 'text-text-secondary' },
      { id: 'vendix', label: this.copy.vendix, text: line.vendix_text, css: 'font-bold text-text-primary' },
      {
        id: 'difference',
        label: this.copy.difference,
        text: line.difference_text ?? '',
        css: line.status === 'review' ? 'font-semibold text-error' : 'text-text-secondary',
      },
    ];
  }

  placeOf(table: ReconciliationReport['imports'][number]['tables'][number]): string {
    return [table.label, table.file_name, table.locator].filter((text, i, all) => !!text && all.indexOf(text) === i).join(' · ');
  }

  countOf({ received, outcomes }: ReconciliationReport['imports'][number]['tables'][number]): string {
    if (received === null || !outcomes) return this.copy.noCount;
    const parts = IMPORT_ROW_OUTCOMES.filter((outcome: ImportRowOutcome) => (outcomes[outcome] ?? 0) > 0).map((outcome) =>
      IMPORT_APPLY_COPY.outcomes[outcome](outcomes[outcome]!),
    );
    return [IMPORT_APPLY_COPY.countRows(received), parts.join(' · ')].filter(Boolean).join(': ');
  }

  update(report: ReconciliationReport): void {
    this.report.set(report);
    this.writing.set(null);
    this.grouping.set(false);
  }

  reload(): void {
    this.attempt.update((n) => n + 1);
  }

  open(...path: string[]): void {
    void this.router.navigate(path);
  }

  download(format: ReconciliationFormat): void {
    const report = this.report();
    if (!report || this.downloading()) return;
    this.downloading.set(format);
    this.api
      .file(report.public_id, format)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (file) => {
          this.downloading.set(null);
          downloadBlob(file, this.copy.fileName(report.number, format));
        },
        error: async (error: unknown) => {
          this.downloading.set(null);
          this.toast.error(await archiveErrorText(error, this.copy.downloadError));
        },
      });
  }

  private focusHeading(): void {
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>('h1')?.focus(), { injector: this.injector });
  }
}
