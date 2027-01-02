import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { EMPTY, Subject, catchError, map, of, switchMap } from 'rxjs';

import { AlertBannerComponent } from '../../../../../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../../../shared/components/input/input.component';
import { ModalComponent } from '../../../../../../../../shared/components/modal/modal.component';
import { SpinnerComponent } from '../../../../../../../../shared/components/spinner/spinner.component';
import { archiveErrorText } from '../archive-error';
import { ImportArchiveErasureApi, type ImportPersonConfirmed, type ImportPersonImpact, type ImportPersonSet } from './archive-erasure.api';
import { IMPORT_ERASURE_COPY } from './archive-erasure.copy';

/** «GÓMEZ, Laura» and «Laura Gomez» are one name, as the server compares them. */
const sameWords = (name: string): string =>
  name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).sort().join(' ');

/**
 * «Borrar datos de una persona» (ODD §18.2, S20; u6-14): her document, what
 * there is of her and what goes with it, ELIMINAR, and what was left.
 */
@Component({
  selector: 'app-import-archive-person-modal',
  standalone: true,
  imports: [AlertBannerComponent, ButtonComponent, FormsModule, InputComponent, ModalComponent, SpinnerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal [isOpen]="true" size="md" [fullScreenOnMobile]="true" [title]="copy.personTitle" [canClose]="mayClose" (isOpenChange)="onOpenChange($event)">
      <div class="flex flex-col gap-4">
        @if (busy()) {
          <p class="flex items-center gap-2 py-6 text-sm text-text-secondary" role="status">
            <app-spinner size="sm" />
            {{ busy() === 'erasing' ? copy.personErasing : copy.personSearching }}
          </p>
        } @else if (done(); as erased) {
          <div role="status" data-testid="person-done">
            <p class="text-base font-semibold text-text-primary">{{ nothingErased() ? copy.personLeft : copy.personDone(erased.rows) }}</p>
            @if (!nothingErased()) {
              <p class="mt-1 text-sm text-text-secondary">{{ copy.personDoneHelp }}</p>
              <p class="mt-1 text-sm text-text-secondary">{{ copy.personTemporary }}</p>
            }
          </div>
        } @else if (view(); as found) {
          @if (nothing()) {
            @if (found.blocked.length === 0) {
              <p class="text-sm text-text-primary" role="status" data-testid="person-none">{{ found.doubtful.length + doubts().length + unnamed().length > 0 ? copy.personOnlyDoubts : copy.personNone }}</p>
            }
          } @else {
            <section class="rounded-xl border border-border bg-background p-3" data-testid="person-impact">
              <h4 class="text-sm font-bold text-text-primary">{{ copy.personFound }}</h4>
              <ul class="mt-2 flex list-disc flex-col gap-1 pl-5 text-sm text-text-primary">
                @if (found.rows > 0) {
                  <li>
                    {{ copy.personRows(found.rows) }}
                    <span class="block text-xs text-text-secondary">{{ copy.personWays(found.by_index, found.by_content, found.same_invoice, found.same_name) }}</span>
                    @if (found.names.length > 0) {
                      <span class="block break-words text-xs font-semibold text-text-primary" data-testid="person-names">{{ copy.personCalled(found.names) }}</span>
                    }
                  </li>
                }
                @if (found.mentions > 0) {
                  <li>{{ copy.personMentions(found.mentions) }}</li>
                }
                @if (found.attachments > 0) {
                  <li>{{ copy.personAttachments(found.attachments) }}</li>
                }
                @if (found.originals > 0) {
                  <li>
                    {{ copy.personOriginals(found.originals) }}
                    @if (found.unread_original_ids.length > 0) {
                      <span class="block text-xs font-semibold text-text-primary">{{ copy.personUnreadOriginal }}</span>
                    }
                  </li>
                }
                <li>{{ copy.personExcels }}</li>
              </ul>
              @if (found.sets.length > 0) {
                <h5 class="mt-3 text-xs font-bold text-text-primary">{{ copy.personWhere }}</h5>
                <ul class="mt-1 flex flex-col gap-1 break-words text-xs text-text-secondary" data-testid="person-sets">
                  @for (set of found.sets.slice(0, maxSets); track $index) {
                    <li>{{ copy.personSet(set.label, set.import_number, set.rows, set.mentions) }}</li>
                  }
                  @if (found.sets.length > maxSets) {
                    <li>{{ copy.personMoreSets(found.sets.length - maxSets) }}</li>
                  }
                </ul>
              }
              <p class="mt-3 text-xs text-text-secondary">{{ copy.personStays }}</p>
            </section>
            @if (sameName() > 0) {
              <label class="flex min-h-11 items-start gap-2 text-sm text-text-primary">
                <input type="checkbox" class="mt-0.5 h-5 w-5 shrink-0 accent-primary" [ngModel]="alsoSame()" (ngModelChange)="onAlsoSame($event)" />
                <span>
                  {{ copy.personSame(sameName()) }}
                  <span class="block break-words text-xs text-text-secondary">{{ copy.personSameHelp(found.names) }}</span>
                </span>
              </label>
            }
          }
          @if (doubts().length > 0) {
            <fieldset class="flex flex-col gap-1" data-testid="person-doubts">
              <legend class="text-sm font-bold text-text-primary">{{ copy.personDoubts }}</legend>
              <p class="text-xs text-text-secondary">{{ copy.personDoubtsHelp }}</p>
              @for (name of doubts(); track name) {
                <label class="flex min-h-11 items-center gap-2 break-words text-sm text-text-primary">
                  <input type="checkbox" class="h-5 w-5 shrink-0 accent-primary" [checked]="confirmed().includes(name)" (change)="toggle(name)" />
                  {{ name }}
                </label>
              }
            </fieldset>
          }
          @if (unnamed().length > 0) {
            <div class="flex flex-col gap-1" data-testid="person-unnamed">
              @for (set of unnamed(); track set.id) {
                <label class="flex min-h-11 items-center gap-2 text-sm text-text-primary">
                  <input type="checkbox" class="h-5 w-5 shrink-0 accent-primary" [checked]="confirmedSets().includes(set.id)" (change)="toggleSet(set.id)" />
                  <span class="min-w-0 break-words">{{ set.text }}</span>
                </label>
              }
              <p class="text-xs text-text-secondary">{{ copy.personUnnamedHelp }}</p>
            </div>
          }
          @if (looking()) {
            <p class="flex items-center gap-2 text-xs text-text-secondary" role="status">
              <app-spinner size="sm" />
              {{ copy.personLooking }}
            </p>
          }
        } @else {
          <form class="flex flex-col gap-3" id="person-search" (ngSubmit)="search()">
            <p class="text-sm text-text-secondary">{{ copy.personHelp }}</p>
            <app-input
              name="document"
              [label]="copy.personDocument"
              [helperText]="copy.personDocumentHelp"
              [maxlength]="64"
              [ngModel]="document()"
              (ngModelChange)="document.set($event)"
            />
          </form>
        }

        @if (!busy() && notes().length > 0) {
          <app-alert-banner variant="warning" icon="alert-triangle" tone="token">
            <ul class="flex flex-col gap-2" data-testid="person-notes">
              @for (note of notes(); track note) {
                <li>{{ note }}</li>
              }
            </ul>
          </app-alert-banner>
        }
        @if (!busy() && canErase()) {
          <form id="person-erase" (ngSubmit)="erase()">
            <app-input name="typed" [label]="copy.typeWord" [error]="mismatch() ? copy.mismatch : undefined" [ngModel]="typed()" (ngModelChange)="onTyped($event)" />
          </form>
        }
        @if (problem()) {
          <p class="text-sm text-text-primary" role="alert" data-testid="person-problem">{{ problem() }}</p>
        }
      </div>

      <div slot="footer" class="flex flex-wrap justify-end gap-2">
        @if (seen() && !busy()) {
          <app-button variant="outline" (clicked)="again()">{{ copy.personAgain }}</app-button>
        }
        <app-button variant="outline" [disabled]="busy() === 'erasing'" (clicked)="closed.emit(erased())">{{ done() ? copy.close : copy.back }}</app-button>
        @if (canErase()) {
          <app-button variant="outline-danger" [disabled]="busy() !== null || looking()" (clicked)="erase()">{{ copy.personConfirm }}</app-button>
        } @else if (!seen()) {
          <app-button variant="primary" [disabled]="busy() !== null || !document().trim()" (clicked)="search()">{{ copy.personSearch }}</app-button>
        }
      </div>
    </app-modal>
  `,
})
export class ImportArchivePersonModalComponent {
  private readonly api = inject(ImportArchiveErasureApi);
  private readonly destroyRef = inject(DestroyRef);

  /** `true`: something was erased, so what is on the screen is old. */
  readonly closed = output<boolean>();

  readonly copy = IMPORT_ERASURE_COPY;
  /** Sets and files named before «y N más». */
  readonly maxSets = 10;
  readonly document = signal('');
  readonly busy = signal<'searching' | 'erasing' | null>(null);
  readonly seen = signal<ImportPersonImpact | null>(null);
  readonly done = signal<ImportPersonImpact | null>(null);
  /** An attempt that was cut may have erased something too. */
  readonly erased = signal(false);
  /** Rows without a document with one of her names. */
  readonly sameName = signal(0);
  readonly alsoSame = signal(false);
  /** Names of rows in doubt that somebody said are of the person. */
  readonly confirmed = signal<readonly string[]>([]);
  /** Sets whose rows with that document say no name, and somebody said are of the person. */
  readonly confirmedSets = signal<readonly number[]>([]);
  /** Where the person's name serves somebody else, without the document: only looked for with the names. */
  readonly called = signal<readonly ImportPersonSet[]>([]);
  /** What goes with those names, counted again: nobody confirms without knowing how much. */
  readonly planned = signal<ImportPersonImpact | null>(null);
  readonly looking = signal(false);
  readonly view = computed(() => this.planned() ?? this.seen());
  private readonly looks = new Subject<void>();
  readonly typed = signal('');
  readonly mismatch = signal(false);
  readonly problem = signal('');

  readonly nothing = computed(() => {
    const seen = this.view();
    return seen !== null && seen.rows + seen.mentions + seen.attachments + seen.originals === 0 && seen.about.length === 0 && seen.unfinished.length === 0;
  });
  readonly nothingErased = computed(() => {
    const done = this.done();
    return done !== null && done.rows + done.mentions + done.attachments + done.originals === 0 && done.blocked.length + done.unfinished.length > 0;
  });
  readonly canErase = computed(() => this.seen() !== null && !this.done() && !this.nothing());
  /** Without the ones already asked in «el mismo nombre». */
  readonly doubts = computed(() => {
    const seen = this.seen();
    const hers = new Set(this.sameName() > 0 ? seen?.names.map(sameWords) : []);
    return [...new Map([...(seen?.doubtful ?? []), ...(seen?.same_figure ?? [])].flatMap((set) => set.names).map((name) => [sameWords(name), name]))].filter(([key]) => !hers.has(key)).map(([, name]) => name).slice(0, 20);
  });
  /** Rows with that document and no name, by set: there is nobody to ask about, so they are confirmed together. */
  readonly unnamed = computed(() => {
    const seen = this.seen();
    const sets = new Map<number, { set: ImportPersonSet; count: number; rows: number[] }>();
    for (const set of [...(seen?.doubtful ?? []), ...(seen?.same_figure ?? [])]) {
      if (set.archive_id === null || set.unnamed === 0) continue;
      const one = sets.get(set.archive_id) ?? { set, count: 0, rows: [] };
      sets.set(set.archive_id, { set, count: one.count + set.unnamed, rows: [...one.rows, ...set.unnamed_rows] });
    }
    return [...sets].map(([id, { set, count, rows }]) => ({ id, text: this.copy.personUnnamed(this.nameOf(set), count, rows) }));
  });
  /** What the person has to know before and after: where nobody could look. */
  readonly notes = computed(() => {
    const impact = this.done() ?? this.view();
    if (!impact) return [];
    const { about, blocked, codes, doubtful, kept, same_figure, same_number, unfinished, unseen } = impact;
    const called = this.called();
    const figures = same_figure.reduce((rows, set) => rows + set.rows, 0);
    return [
      unfinished.length > 0 ? this.copy.personUnfinished : '',
      doubtful.length > 0 ? this.copy.personDoubtful(doubtful.reduce((rows, set) => rows + set.rows, 0), this.listed(doubtful.map((set) => this.nameOf(set)))) : '',
      figures > 0 ? this.copy.personSameFigure(figures, this.listed(same_figure.map((set) => this.nameOf(set)))) : '',
      same_number.length > 0 ? this.copy.personSameNumber(this.listed(same_number.map((set) => this.nameOf(set)))) : '',
      called.length > 0 ? this.copy.personCalledElsewhere(called.reduce((rows, set) => rows + set.rows, 0), this.listed(called.map((set) => this.nameOf(set)))) : '',
      kept.length > 0 ? this.copy.personKept(kept.length, this.listed(kept.map((file) => [file.file_name, this.nameOf(file)].filter(Boolean).join(' en ')))) : '',
      codes.length > 0 ? this.copy.personCodes(this.listed(codes)) : '',
      about.length > 0 ? this.copy.personAbout(this.listed(about.map((set) => this.nameOf(set)))) : '',
      blocked.length > 0 ? this.copy.personBlocked(blocked.length) : '',
      unseen && unseen.open > 0 ? this.copy.personOpen(unseen.open) : '',
      unseen && unseen.reviewing > 0 ? this.copy.personReviewing(unseen.reviewing) : '',
      unseen && unseen.failed > 0 ? this.copy.personFailed(unseen.failed) : '',
      unseen && unseen.unread > 0 ? this.copy.personUnread(unseen.unread) : '',
      unseen && unseen.unlinked > 0 ? this.copy.personUnlinked(unseen.unlinked) : '',
    ].filter(Boolean);
  });

  private nameOf(set: Pick<ImportPersonSet, 'label' | 'import_number'>): string {
    return this.copy.personSet(set.label, set.import_number, 0, 0);
  }

  private listed(names: readonly string[]): string {
    const all = [...new Set(names)];
    return [all.slice(0, this.maxSets).join(', '), all.length > this.maxSets ? this.copy.personMoreSets(all.length - this.maxSets) : ''].filter(Boolean).join(' ');
  }

  constructor() {
    this.looks
      .pipe(
        // Another name marked meanwhile: only the last answer counts.
        switchMap(() => {
          if (!this.alsoSame() && this.confirmed().length + this.confirmedSets().length === 0) {
            this.planned.set(null);
            this.looking.set(false);
            return EMPTY;
          }
          this.looking.set(true);
          return this.api.previewPerson(this.document().trim(), this.said()).pipe(
            catchError((error: unknown) => {
              // Not counted, so not confirmed.
              this.alsoSame.set(false);
              this.confirmed.set([]);
              this.confirmedSets.set([]);
              this.planned.set(null);
              this.looking.set(false);
              void this.failed(error);
              return EMPTY;
            }),
          );
        }),
        takeUntilDestroyed(),
      )
      .subscribe((planned) => {
        this.planned.set(planned);
        this.looking.set(false);
      });
  }

  /** What the owner said is of the person. */
  private said(): ImportPersonConfirmed {
    return { names: [...(this.alsoSame() ? (this.seen()?.names ?? []) : []), ...this.confirmed()], sets: this.confirmedSets() };
  }

  readonly mayClose = (): boolean => this.busy() !== 'erasing';

  search(): void {
    const document = this.document().trim();
    if (!document || this.busy()) return;
    this.busy.set('searching');
    this.problem.set('');
    this.api
      .previewPerson(document)
      .pipe(
        // Her names are known only at the end: a second look says who else is called like that without a document.
        switchMap((seen) => (seen.names.length > 0 ? this.api.previewPerson(document, { names: seen.names }).pipe(map((named) => ({ seen, more: named.rows - seen.rows, called: named.called }))) : of({ seen, more: 0, called: [] }))),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: ({ seen, more, called }) => {
          this.busy.set(null);
          this.sameName.set(Math.max(0, more));
          this.called.set(called);
          this.seen.set(seen);
        },
        error: (error: unknown) => void this.failed(error),
      });
  }

  toggle(name: string): void {
    this.confirmed.update((names) => (names.includes(name) ? names.filter((one) => one !== name) : [...names, name]));
    this.problem.set('');
    this.looks.next();
  }

  toggleSet(id: number): void {
    this.confirmedSets.update((sets) => (sets.includes(id) ? sets.filter((one) => one !== id) : [...sets, id]));
    this.problem.set('');
    this.looks.next();
  }

  onAlsoSame(also: boolean): void {
    this.alsoSame.set(also);
    this.looks.next();
  }

  onTyped(value: string): void {
    this.typed.set(value);
    this.mismatch.set(false);
  }

  erase(): void {
    if (!this.seen() || this.busy() || this.looking()) return;
    const typed = this.typed().trim().toUpperCase();
    if (typed !== this.copy.word) {
      this.mismatch.set(true);
      return;
    }
    this.busy.set('erasing');
    this.problem.set('');
    this.erased.set(true);
    this.api
      .erasePerson(this.document().trim(), typed, this.said())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (done) => {
          this.busy.set(null);
          this.done.set(done);
          // Nothing of her stays on the screen.
          this.document.set('');
        },
        error: (error: unknown) => void this.failed(error),
      });
  }

  again(): void {
    this.seen.set(null);
    this.done.set(null);
    this.document.set('');
    this.typed.set('');
    this.mismatch.set(false);
    this.alsoSame.set(false);
    this.confirmed.set([]);
    this.confirmedSets.set([]);
    this.called.set([]);
    // Lets go of a count on its way.
    this.looks.next();
    this.sameName.set(0);
    this.problem.set('');
  }

  onOpenChange(open: boolean): void {
    if (!open) this.closed.emit(this.erased());
  }

  private async failed(error: unknown): Promise<void> {
    const text = await archiveErrorText(error, this.copy.personError);
    this.busy.set(null);
    this.problem.set(text);
  }
}
