import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { SpinnerComponent } from '../../../../../../../shared/components/spinner/spinner.component';
import { IMPORT_ARCHIVE_COPY, importArchiveDate } from '../../constants/copy/archive';
import { importThousands } from '../../constants/copy/common';
import { IMPORTS_BASE_ROUTE } from '../../constants/import-return';
import { ImportArchiveApi, type ImportArchiveFilter, type ImportArchiveSet } from '../../services/archive.api';
import { archiveErrorText } from './archive-error';
import { ImportArchiveExportComponent } from './archive-export.component';
import { ImportArchiveImportNowComponent } from './archive-import-now.component';
import { ImportArchiveOriginalComponent } from './archive-original.component';
import { ImportArchiveAttachmentsComponent } from './erasure/archive-attachments.component';
import { ImportArchiveSetDeleteComponent } from './erasure/archive-set-delete.component';

/** What a sheet had above its table: the lines, or why they are not there. */
interface Above {
  lines: string[] | null;
  problem: string;
}

/**
 * The files the rows of a type came from (ODD §18.5): name, system, dates,
 * rows and import. One opens to show what its sheet had above the table and to
 * download it.
 */
@Component({
  selector: 'app-import-archive-files-modal',
  standalone: true,
  imports: [
    ButtonComponent,
    IconComponent,
    ImportArchiveAttachmentsComponent,
    ImportArchiveExportComponent,
    ImportArchiveImportNowComponent,
    ImportArchiveOriginalComponent,
    ImportArchiveSetDeleteComponent,
    ModalComponent,
    RouterLink,
    SpinnerComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="true"
      size="md"
      [fullScreenOnMobile]="true"
      [title]="copy.filesTitle(label())"
      (isOpenChange)="onOpenChange($event)"
    >
      @if (failed()) {
        <div class="flex flex-col items-start gap-3" role="alert">
          <p class="text-sm text-text-primary">{{ copy.filesError }}</p>
          <app-button variant="outline" size="sm" (clicked)="retry.emit()">{{ copy.retry }}</app-button>
        </div>
      } @else if (sets(); as files) {
        <p class="mb-3 text-sm text-text-secondary">{{ filtered() ? copy.filesFiltered : copy.filesWhole }}</p>
        <ul class="flex flex-col gap-3">
          @for (set of files; track set.id) {
            <li class="rounded-2xl border border-border bg-surface" [attr.data-set]="set.id">
              @if (set.missing_permissions.length > 0) {
                <p class="flex items-center gap-2 p-3 text-sm text-text-secondary">
                  <app-icon name="lock" [size]="16" class="shrink-0" aria-hidden="true" />
                  <span>{{ set.name }}. {{ copy.filesLocked }}</span>
                </p>
              } @else {
                <h4>
                  <button
                    type="button"
                    class="flex w-full items-center gap-3 rounded-2xl p-3 text-left transition-colors hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                    [attr.aria-expanded]="open() === set.id"
                    [attr.aria-controls]="'archive-set-' + set.id"
                    (click)="toggle(set.id)"
                  >
                    <span class="flex min-w-0 flex-1 flex-col">
                      <span class="break-words text-sm font-semibold text-text-primary">{{ set.name }}</span>
                      <span class="break-words text-xs text-text-secondary">{{ facts(set) }}</span>
                    </span>
                    <app-icon
                      name="chevron-right"
                      [size]="16"
                      class="shrink-0 text-text-secondary motion-safe:transition-transform"
                      [class.rotate-90]="open() === set.id"
                      aria-hidden="true"
                    />
                  </button>
                </h4>
                @if (open() === set.id) {
                  <div [id]="'archive-set-' + set.id" class="flex flex-col gap-3 border-t border-border p-3">
                    @if (above(); as sheet) {
                      @if (sheet.problem) {
                        <p class="text-xs text-text-secondary" role="status">{{ sheet.problem }}</p>
                      } @else if (sheet.lines?.length) {
                        <div data-testid="set-above">
                          <p class="text-xs font-semibold text-text-secondary">{{ copy.filesAbove }}</p>
                          @for (line of sheet.lines; track $index) {
                            <p class="break-words text-sm text-text-primary">{{ line }}</p>
                          }
                        </div>
                      }
                    } @else {
                      <p class="flex items-center gap-2 text-xs text-text-secondary" role="status">
                        <app-spinner size="sm" />
                        {{ copy.filesAboveLoading }}
                      </p>
                    }
                    @if (canImport() && set.can_import) {
                      <app-import-archive-import-now [archiveId]="set.id" [name]="set.name" />
                    }
                    @if (set.kind !== 'document') {
                      <app-import-archive-export [archiveId]="set.id" [name]="set.name" [filter]="filter()" />
                    }
                    <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
                      <app-import-archive-original [publicId]="set.import.public_id" [original]="set.original" />
                      <a
                        class="rounded-md text-xs font-semibold text-primary-on-tint underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                        [routerLink]="[importsRoute, set.import.public_id]"
                        >{{ copy.seeImport(set.import.number) }}</a
                      >
                    </div>
                    @if (set.kind !== 'document') {
                      <app-import-archive-attachments
                        [archiveId]="set.id"
                        [name]="set.name"
                        [canAdd]="canImport() && set.status === 'complete'"
                      />
                    }
                    @if (canDelete()) {
                      <app-import-archive-set-delete [set]="set" (removed)="removed.emit()" />
                    }
                  </div>
                }
              }
            </li>
          }
        </ul>
      } @else {
        <div class="flex justify-center py-6" role="status">
          <app-spinner />
          <span class="sr-only">{{ copy.filesLoading }}</span>
        </div>
      }
      <div slot="footer" class="flex justify-end">
        <app-button variant="outline" (clicked)="closed.emit()">{{ copy.close }}</app-button>
      </div>
    </app-modal>
  `,
})
export class ImportArchiveFilesModalComponent {
  private readonly api = inject(ImportArchiveApi);
  private readonly destroyRef = inject(DestroyRef);

  /** Name of the type («Ventas»). */
  readonly label = input.required<string>();
  /** `null` while they load. */
  readonly sets = input.required<readonly ImportArchiveSet[] | null>();
  readonly failed = input(false);
  readonly filter = input<ImportArchiveFilter>({});
  /** This person may start an import. */
  readonly canImport = input(false);
  /** This person may delete what is kept. */
  readonly canDelete = input(false);
  readonly closed = output<void>();
  /** One of the files is not there any more. */
  readonly removed = output<void>();
  readonly retry = output<void>();

  readonly copy = IMPORT_ARCHIVE_COPY;
  readonly importsRoute = IMPORTS_BASE_ROUTE;
  readonly filtered = computed(() => Object.keys(this.filter()).length > 0);
  readonly open = signal<number | null>(null);
  private readonly known = signal<Readonly<Record<number, Above>>>({});
  readonly above = computed(() => this.known()[this.open() ?? 0] ?? null);

  constructor() {
    // A single file needs no choice.
    effect(() => {
      const [only, ...more] = this.sets() ?? [];
      if (only && more.length === 0 && only.missing_permissions.length === 0) untracked(() => this.show(only.id));
    });
  }

  facts(set: ImportArchiveSet): string {
    const { period } = set;
    return [
      `${this.copy.filesSystem}: ${set.source_system ? this.copy.system(set.source_system) : this.copy.filesNoSystem}`,
      period
        ? `${this.copy.filesPeriod}: ${this.copy.period(importArchiveDate(period.from), importArchiveDate(period.to))}`
        : this.copy.filesNoDates,
      `${this.copy.filesRows}: ${importThousands(set.row_count)}`,
      `${this.copy.filesImport} #${set.import.number}`,
    ].join(' · ');
  }

  toggle(id: number): void {
    if (this.open() === id) this.open.set(null);
    else this.show(id);
  }

  onOpenChange(open: boolean): void {
    if (!open) this.closed.emit();
  }

  private show(id: number): void {
    this.open.set(id);
    const known = this.known()[id];
    if (known && !known.problem) return;
    this.known.update(({ [id]: _, ...rest }) => rest);
    this.api
      .set(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ above }) =>
          this.note(id, {
            lines: above.map((cells) => cells.filter((cell) => cell.trim()).join(' · ')),
            problem: '',
          }),
        error: async (error: unknown) =>
          this.note(id, { lines: null, problem: await archiveErrorText(error, this.copy.filesAboveError) }),
      });
  }

  private note(id: number, above: Above): void {
    this.known.update((known) => ({ ...known, [id]: above }));
  }
}
