import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  linkedSignal,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { parseApiErrorAsync } from '../../../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { IMPORT_PERMISSIONS, type ImportSourceView } from '../../../../../../../shared/constants/imports-contract';
import { downloadBlob } from '../../../../../../../shared/utils/download-blob.util';
import { IMPORT_ORIGINAL_COPY } from '../../constants/copy/apply';
import { IMPORTS_BASE_ROUTE } from '../../constants/import-return';
import { ImportSourceArchiveApi } from '../../services/source-archive.api';

type OriginalSource = Pick<ImportSourceView, 'source_id' | 'file_name' | 'original'>;

/**
 * «Descargar archivo original» and, for the owner, «Eliminar archivo
 * original» (ODD §18.2, u6-01), one line per file. Used by «Listo», by the
 * closure of a load that wrote nothing and by the history.
 *
 * The confirmation opens in place, not in another modal: in the history this
 * block already lives inside one.
 */
@Component({
  selector: 'app-import-original-file',
  standalone: true,
  imports: [ButtonComponent, FormsModule, IconComponent, InputComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (canRead() || canDelete()) {
      <ul class="flex flex-col gap-3">
        @for (source of sources(); track source.source_id) {
          <li class="flex flex-col gap-2" [attr.data-source]="source.source_id">
            @if (missing(source); as reason) {
              <p class="flex items-start gap-1.5 text-xs text-text-secondary" role="status">
                <app-icon name="info" [size]="14" class="mt-px shrink-0" aria-hidden="true" />
                <span class="min-w-0 break-words">{{ source.file_name }}: {{ reason }}</span>
              </p>
            } @else {
              <div class="flex flex-wrap items-center gap-2">
                <span class="min-w-0 flex-1 truncate text-sm text-text-primary" [title]="source.file_name">{{
                  source.file_name
                }}</span>
                @if (canRead()) {
                  <app-button
                    variant="outline"
                    size="sm"
                    [loading]="downloading() === source.source_id"
                    [ariaLabel]="copy.downloadOf(source.file_name)"
                    (clicked)="download(source)"
                  >
                    <app-icon slot="icon" name="download" [size]="14" />
                    {{ copy.download }}
                  </app-button>
                }
                @if (canDelete() && asking() !== source.source_id) {
                  <app-button
                    variant="ghost"
                    size="sm"
                    [ariaLabel]="copy.deleteOf(source.file_name)"
                    (clicked)="ask(source.source_id)"
                  >
                    <app-icon slot="icon" name="trash-2" [size]="14" />
                    {{ copy.delete }}
                  </app-button>
                }
              </div>
              @if (asking() === source.source_id) {
                <form
                  class="flex flex-col gap-3 rounded-xl border border-error/25 bg-error/5 p-3"
                  role="group"
                  [attr.aria-label]="copy.confirmTitle"
                  data-testid="delete-original"
                  (ngSubmit)="remove(source)"
                >
                  <div class="text-sm text-text-primary">
                    <p class="font-medium">{{ copy.confirmTitle }}</p>
                    <p>{{ copy.confirmText }}</p>
                    <a
                      class="mt-1 inline-block rounded-md font-semibold text-primary-on-tint underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                      data-testid="delete-rows"
                      [routerLink]="archiveRoute"
                      >{{ copy.confirmRows }}</a
                    >
                  </div>
                  <app-input
                    size="sm"
                    name="typed"
                    [label]="copy.confirmLabel"
                    [error]="mismatch() ? copy.confirmMismatch : undefined"
                    [ngModel]="typed()"
                    (ngModelChange)="onTyped($event)"
                  />
                  <div class="flex flex-wrap justify-end gap-2">
                    <app-button variant="outline" size="sm" [disabled]="deleting()" (clicked)="cancel()">{{
                      copy.confirmBack
                    }}</app-button>
                    <app-button type="submit" variant="outline-danger" size="sm" [loading]="deleting()">{{
                      copy.confirmAction
                    }}</app-button>
                  </div>
                </form>
              }
            }
          </li>
        }
      </ul>
    }
  `,
})
export class ImportOriginalFileComponent {
  private readonly api = inject(ImportSourceArchiveApi);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly publicId = input.required<string>();
  readonly sources = input.required<readonly OriginalSource[]>();

  readonly copy = IMPORT_ORIGINAL_COPY;
  /** Where the whole set is deleted. */
  readonly archiveRoute = [IMPORTS_BASE_ROUTE, 'archive'];
  readonly canRead = computed(() => this.auth.isOwner() || this.auth.hasPermission(IMPORT_PERMISSIONS.archive_read));
  /** Only the owner role carries this permission; the server checks it again. */
  readonly canDelete = computed(
    () => this.auth.isOwner() || this.auth.hasPermission(IMPORT_PERMISSIONS.archive_delete),
  );

  readonly downloading = signal<number | null>(null);
  readonly deleting = signal(false);
  readonly asking = signal<number | null>(null);
  readonly typed = signal('');
  readonly mismatch = signal(false);
  /** Files found without a copy since the import was read, and why. */
  private readonly gone = linkedSignal<string, Readonly<Record<number, string>>>({
    source: this.publicId,
    computation: () => ({}),
  });

  /** Why the file cannot be downloaded; empty while its copy is there. */
  missing({ source_id, original }: OriginalSource): string {
    const known = original === 'deleted' ? this.copy.deleted : original === 'none' ? this.copy.notKept : '';
    return this.gone()[source_id] ?? known;
  }

  download(source: OriginalSource): void {
    if (this.downloading() !== null) return;
    this.downloading.set(source.source_id);
    this.api
      .download(this.publicId(), source.source_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (file) => {
          this.downloading.set(null);
          downloadBlob(file, source.file_name);
        },
        error: (error: unknown) => {
          this.downloading.set(null);
          void this.onError(error, source.source_id, this.copy.downloadError);
        },
      });
  }

  ask(sourceId: number): void {
    this.typed.set('');
    this.mismatch.set(false);
    this.asking.set(sourceId);
    afterNextRender(
      () => this.host.nativeElement.querySelector<HTMLInputElement>('[data-testid="delete-original"] input')?.focus(),
      { injector: this.injector },
    );
  }

  cancel(): void {
    this.asking.set(null);
  }

  onTyped(value: string): void {
    this.typed.set(value);
    this.mismatch.set(false);
  }

  remove(source: Pick<ImportSourceView, 'source_id'>): void {
    if (this.deleting()) return;
    const typed = this.typed().trim();
    if (typed !== this.copy.confirmWord) {
      this.mismatch.set(true);
      return;
    }
    this.deleting.set(true);
    this.api
      .remove(this.publicId(), source.source_id, typed)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.deleting.set(false);
          this.setGone(source.source_id, this.copy.deleted);
        },
        error: (error: unknown) => {
          this.deleting.set(false);
          void this.onError(error, source.source_id, this.copy.deleteError);
        },
      });
  }

  /** 404: there is no copy; 409 and 403: not now or not for you. The server says why; anything else can be tried again. */
  private async onError(error: unknown, sourceId: number, fallback: string): Promise<void> {
    const status = (error as { status?: number })?.status;
    const { errorCode, devMessage } = await parseApiErrorAsync(error);
    if (status === 404 && errorCode && devMessage) this.setGone(sourceId, devMessage);
    else this.toast.error((status === 409 || status === 403) && devMessage ? devMessage : fallback);
  }

  private setGone(sourceId: number, reason: string): void {
    this.asking.set(null);
    this.gone.update((gone) => ({ ...gone, [sourceId]: reason }));
  }
}
