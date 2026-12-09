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
import { DecimalPipe } from '@angular/common';
import { Subject, debounceTime, switchMap, tap, catchError, of } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { ConfirmationModalComponent } from '../../../../../../../shared/components/confirmation-modal/confirmation-modal.component';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import {
  PRINT_IMAGE_ACCEPT,
  PRINT_IMAGE_ALT_MAX_LENGTH,
  PRINT_IMAGE_FILE_RULE_MESSAGE,
} from '../../../../../../../core/lib/print-image';
import {
  PrintImageItem,
  PrintImagePage,
  PrintImageUse,
  PrintImagesService,
  printImageUsesOf,
} from '../../services/print-images.service';
import { PrintUploadProgressComponent } from '../print-upload-progress/print-upload-progress.component';

const PAGE_SIZE = 24;
const SKELETON_TILES = [1, 2, 3, 4, 5, 6, 7, 8];

/**
 * QUI-1200 (S7, D3, D7, D19) · Gallery of the store for the «Imagen» block.
 *
 * Lists the images of the store (search and «Ver más»), uploads a PNG, JPG or
 * WebP of up to 5 MB and returns the chosen one. Deleting an image used by a
 * format is refused by the API (409) and the modal lists where it is used.
 * Same structure as the gallery of Apps, without depending on that module.
 */
@Component({
  selector: 'app-print-image-library-modal',
  standalone: true,
  imports: [DecimalPipe, IconComponent, ModalComponent, ConfirmationModalComponent, PrintUploadProgressComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="open()"
      title="Galería de imágenes"
      subtitle="Imágenes de tu tienda para firmas, sellos, códigos fijos o contramarcas."
      size="xl-mid"
      [fullScreenOnMobile]="true"
      (closed)="closed.emit()"
    >
      <div class="space-y-3" data-testid="print-image-library">
        <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
          <label class="relative flex-1">
            <span class="sr-only">Buscar por texto alternativo</span>
            <app-icon
              name="search"
              [size]="14"
              class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-text-tertiary"
            ></app-icon>
            <input
              type="search"
              class="h-10 w-full rounded-xl border border-border bg-surface-secondary pl-8 pr-3 text-sm text-text-primary focus:border-primary focus:outline-none"
              placeholder="Buscar por texto alternativo"
              [value]="search()"
              (input)="onSearch($any($event.target).value)"
              data-testid="print-image-search"
            />
          </label>
          <label
            class="inline-flex h-10 cursor-pointer items-center justify-center gap-2 rounded-xl bg-primary px-4 text-sm font-semibold text-surface transition hover:bg-primary/90 focus-within:ring-2 focus-within:ring-primary/20"
            [class.pointer-events-none]="uploading()"
            [class.opacity-60]="uploading()"
          >
            <input
              type="file"
              class="sr-only"
              [accept]="accept"
              [disabled]="uploading()"
              (change)="onFileInput($event)"
              data-testid="print-image-file-input"
            />
            <app-icon name="upload" [size]="16"></app-icon>
            {{ uploading() ? 'Subiendo…' : 'Subir imagen' }}
          </label>
        </div>

        <div
          class="flex items-center gap-2 rounded-xl border border-dashed px-3 py-2 text-xs text-text-secondary transition"
          [class]="dragging() ? 'border-primary bg-primary/5' : 'border-border'"
          (dragover)="onDragOver($event)"
          (dragleave)="dragging.set(false)"
          (drop)="onDrop($event)"
          data-testid="print-image-dropzone"
        >
          <app-icon name="upload-cloud" [size]="16" class="shrink-0 text-primary"></app-icon>
          <span>Arrastra una imagen aquí. {{ fileRule }}</span>
        </div>

        @if (uploading()) {
          <app-print-upload-progress></app-print-upload-progress>
        }

        @if (uploadError(); as message) {
          <div class="flex items-start gap-2 rounded-xl border border-error/25 bg-error/10 p-2.5 text-xs text-error" role="alert" data-testid="print-image-upload-error">
            <app-icon name="alert-circle" [size]="14" class="mt-0.5 shrink-0"></app-icon>
            <span class="flex-1">{{ message }}</span>
            <button type="button" class="shrink-0 rounded-md p-0.5 hover:bg-error/15 cursor-pointer" aria-label="Cerrar aviso" (click)="uploadError.set(null)">
              <app-icon name="x" [size]="12"></app-icon>
            </button>
          </div>
        }

        @if (blockedUses(); as uses) {
          <div class="rounded-xl border border-warning/25 bg-warning/5 p-2.5 text-xs text-text-primary" role="alert" data-testid="print-image-in-use">
            <div class="flex items-start gap-2">
              <app-icon name="alert-triangle" [size]="14" class="mt-0.5 shrink-0 text-warning"></app-icon>
              <div class="flex-1 space-y-1">
                <p class="font-semibold">No se puede eliminar: la imagen está en uso.</p>
                <p class="text-text-secondary">Quítala de estos formatos y vuelve a intentarlo:</p>
                <ul class="list-disc pl-4 text-text-secondary">
                  @for (use of uses; track use.kind + use.ref) {
                    <li>{{ use.label }}</li>
                  }
                </ul>
              </div>
              <button type="button" class="shrink-0 rounded-md p-0.5 hover:bg-warning/15 cursor-pointer" aria-label="Cerrar aviso" (click)="blockedUses.set(null)">
                <app-icon name="x" [size]="12"></app-icon>
              </button>
            </div>
          </div>
        }

        @if (loadError() && items().length === 0) {
          <div class="flex flex-col items-center gap-3 py-10 text-center" role="alert" data-testid="print-image-load-error">
            <app-icon name="alert-circle" [size]="28" class="text-error"></app-icon>
            <p class="text-sm text-text-secondary">{{ loadError() }}</p>
            <button
              type="button"
              class="inline-flex h-10 items-center gap-2 rounded-xl border border-border bg-surface px-4 text-sm font-medium text-text-primary hover:bg-surface-hover cursor-pointer"
              (click)="retry()"
              data-testid="print-image-retry"
            >
              <app-icon name="refresh-cw" [size]="14"></app-icon>
              Reintentar
            </button>
          </div>
        } @else if (loading() && items().length === 0) {
          <ul class="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4" aria-busy="true" aria-label="Cargando imágenes" data-testid="print-image-skeleton">
            @for (tile of skeletonTiles; track tile) {
              <li class="aspect-square animate-pulse rounded-2xl bg-surface-secondary"></li>
            }
          </ul>
        } @else if (items().length === 0) {
          <div class="flex flex-col items-center gap-2 py-10 text-center" data-testid="print-image-empty">
            <app-icon name="images" [size]="28" class="text-text-tertiary"></app-icon>
            @if (search().trim()) {
              <p class="text-sm text-text-secondary">No hay imágenes que coincidan con «{{ search().trim() }}».</p>
            } @else {
              <p class="text-sm text-text-secondary">Aún no tienes imágenes. Sube la primera.</p>
            }
          </div>
        } @else {
          <ul class="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4" data-testid="print-image-grid">
            @for (item of items(); track item.id) {
              <li
                class="flex flex-col overflow-hidden rounded-2xl border bg-surface"
                [class]="item.id === selectedId() ? 'border-primary ring-2 ring-primary/20' : 'border-border'"
                [attr.data-testid]="'print-image-item-' + item.id"
              >
                <button
                  type="button"
                  class="flex aspect-square items-center justify-center bg-surface-secondary p-2 cursor-pointer hover:bg-surface-hover"
                  [attr.aria-label]="'Usar ' + (item.alt || 'imagen ' + item.id)"
                  [attr.aria-pressed]="item.id === selectedId()"
                  (click)="choose(item)"
                  [attr.data-testid]="'print-image-choose-' + item.id"
                >
                  @if (item.thumb_url || item.url) {
                    <img [src]="item.thumb_url || item.url" [alt]="item.alt ?? ''" loading="lazy" class="max-h-full max-w-full object-contain" />
                  } @else {
                    <app-icon name="image-off" [size]="22" class="text-text-tertiary"></app-icon>
                  }
                </button>
                @if (editingAltId() === item.id) {
                  <form
                    class="space-y-1.5 border-t border-border p-2"
                    (submit)="$event.preventDefault(); saveAlt(item)"
                    [attr.data-testid]="'print-image-alt-form-' + item.id"
                  >
                    <label [attr.for]="'print-image-alt-' + item.id" class="block text-xs font-medium text-text-secondary">Texto alternativo</label>
                    <input
                      [id]="'print-image-alt-' + item.id"
                      type="text"
                      [attr.maxlength]="altMax"
                      [value]="altDraft()"
                      (input)="altDraft.set($any($event.target).value)"
                      (keydown.escape)="cancelAlt()"
                      placeholder="Ej.: Firma del gerente"
                      [attr.data-testid]="'print-image-alt-input-' + item.id"
                      class="h-10 w-full rounded-xl border border-border bg-surface-secondary px-2.5 text-xs text-text-primary placeholder:text-text-tertiary focus:border-primary focus:outline-none"
                    />
                    @if (altError(); as message) {
                      <p class="text-xs text-error" role="alert">{{ message }}</p>
                    }
                    <div class="flex gap-1">
                      <button
                        type="submit"
                        class="inline-flex h-10 flex-1 items-center justify-center gap-1 rounded-xl bg-primary px-2 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
                        [disabled]="savingAlt()"
                        [attr.data-testid]="'print-image-alt-save-' + item.id"
                      >
                        <app-icon name="check" [size]="12"></app-icon>
                        {{ savingAlt() ? 'Guardando…' : 'Guardar' }}
                      </button>
                      <button
                        type="button"
                        class="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-border text-text-secondary hover:bg-surface-hover cursor-pointer"
                        aria-label="Cancelar"
                        (click)="cancelAlt()"
                      >
                        <app-icon name="x" [size]="14"></app-icon>
                      </button>
                    </div>
                  </form>
                } @else {
                  <div class="flex items-center gap-1 border-t border-border px-2 py-1.5">
                    <div class="min-w-0 flex-1">
                      <p class="truncate text-xs font-medium text-text-primary">{{ item.alt || 'Sin texto alternativo' }}</p>
                      <p class="text-xs text-text-tertiary">
                        {{ item.size_bytes / 1024 | number: '1.0-0' }} KB
                        @if (item.in_use.length > 0) {
                          · En uso
                        }
                      </p>
                    </div>
                    <button
                      type="button"
                      class="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary cursor-pointer"
                      [attr.aria-label]="'Editar el texto alternativo de ' + (item.alt || 'imagen ' + item.id)"
                      title="Editar texto alternativo"
                      (click)="editAlt(item)"
                      [attr.data-testid]="'print-image-alt-edit-' + item.id"
                    >
                      <app-icon name="pencil" [size]="14"></app-icon>
                    </button>
                    <button
                      type="button"
                      class="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-error/15 hover:text-error cursor-pointer"
                      [attr.aria-label]="'Eliminar ' + (item.alt || 'imagen ' + item.id)"
                      title="Eliminar de la galería"
                      (click)="askRemove(item)"
                      [attr.data-testid]="'print-image-remove-' + item.id"
                    >
                      <app-icon name="trash-2" [size]="14"></app-icon>
                    </button>
                  </div>
                }
              </li>
            }
          </ul>
          @if (hasMore()) {
            <div class="flex justify-center">
              <button
                type="button"
                class="inline-flex h-10 items-center gap-2 rounded-xl border border-border bg-surface px-4 text-sm font-medium text-text-primary hover:bg-surface-hover disabled:opacity-50 cursor-pointer"
                [disabled]="loading()"
                (click)="loadMore()"
              >
                {{ loading() ? 'Cargando…' : 'Ver más' }}
              </button>
            </div>
          }
        }
      </div>
    </app-modal>

    <app-confirmation-modal
      [isOpen]="removing() !== null"
      (isOpenChange)="!$event && removing.set(null)"
      title="Eliminar imagen"
      message="La imagen sale de la galería de la tienda (también de la galería de Apps). Si algún formato de impresión la usa, no se eliminará."
      confirmText="Eliminar"
      confirmVariant="danger"
      (confirm)="confirmRemove()"
    />
  `,
  styles: [
    `
      :host {
        display: contents;
      }
    `,
  ],
})
export class PrintImageLibraryModalComponent {
  private readonly images = inject(PrintImagesService);
  private readonly destroyRef = inject(DestroyRef);

  readonly open = input(false);
  /** Gallery image the block uses now (highlighted). */
  readonly selectedId = input<number | null>(null);
  readonly closed = output<void>();
  readonly picked = output<PrintImageItem>();

  readonly accept = PRINT_IMAGE_ACCEPT;
  readonly fileRule = PRINT_IMAGE_FILE_RULE_MESSAGE;
  readonly skeletonTiles = SKELETON_TILES;

  readonly items = signal<PrintImageItem[]>([]);
  readonly total = signal(0);
  readonly loading = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly uploading = signal(false);
  readonly uploadError = signal<string | null>(null);
  readonly blockedUses = signal<PrintImageUse[] | null>(null);
  readonly removing = signal<PrintImageItem | null>(null);
  readonly search = signal('');
  readonly dragging = signal(false);
  /** r2 N4 — gallery image whose alternative text is being edited (search finds by it). */
  readonly editingAltId = signal<number | null>(null);
  readonly altDraft = signal('');
  readonly savingAlt = signal(false);
  readonly altError = signal<string | null>(null);
  readonly altMax = PRINT_IMAGE_ALT_MAX_LENGTH;

  readonly hasMore = computed(() => this.items().length < this.total());

  private page = 1;
  private readonly queries = new Subject<{ term: string; page: number; replace: boolean }>();

  constructor() {
    // One pipeline for search and pages: debounced and cancelled, so an old
    // answer never overwrites a newer one.
    this.queries
      .pipe(
        debounceTime(250),
        tap(() => {
          this.loading.set(true);
          this.loadError.set(null);
        }),
        switchMap((query) =>
          this.images.list({ search: query.term, page: query.page, limit: PAGE_SIZE }).pipe(
            tap((result: PrintImagePage) => {
              this.total.set(result.total);
              this.items.set(query.replace ? result.data : [...this.items(), ...result.data]);
              this.loading.set(false);
            }),
            catchError((error: unknown) => {
              this.loading.set(false);
              this.loadError.set(
                `No pudimos cargar la galería. ${parseApiError(error).userMessage}`.trim(),
              );
              return of(null);
            }),
          ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe();

    // Opening shows a fresh first page.
    effect(() => {
      if (!this.open()) return;
      untracked(() => {
        this.uploadError.set(null);
        this.blockedUses.set(null);
        this.page = 1;
        this.query(this.search(), 1, true);
      });
    });
  }

  onSearch(value: string): void {
    this.search.set(value);
    this.page = 1;
    this.query(value, 1, true);
  }

  retry(): void {
    this.page = 1;
    this.query(this.search(), 1, true);
  }

  loadMore(): void {
    this.page += 1;
    this.query(this.search(), this.page, false);
  }

  onFileInput(event: Event): void {
    const target = event.target as HTMLInputElement;
    const file = target.files?.[0];
    target.value = '';
    if (file) this.upload(file);
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    this.dragging.set(true);
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragging.set(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) this.upload(file);
  }

  /** Type and size are checked by the service; the new image goes first and is chosen. */
  upload(file: File): void {
    if (this.uploading()) return;
    this.uploadError.set(null);
    this.uploading.set(true);
    this.images
      .uploadChecked(file)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (saved) => {
          this.uploading.set(false);
          this.items.set([saved, ...this.items().filter((item) => item.id !== saved.id)]);
          this.total.set(this.total() + 1);
          this.loadError.set(null);
          this.choose(saved);
        },
        error: (error: Error) => {
          this.uploading.set(false);
          this.uploadError.set(error.message);
        },
      });
  }

  choose(item: PrintImageItem): void {
    this.picked.emit(item);
    this.closed.emit();
  }

  askRemove(item: PrintImageItem): void {
    this.blockedUses.set(null);
    this.removing.set(item);
  }

  confirmRemove(): void {
    const item = this.removing();
    this.removing.set(null);
    if (!item) return;
    this.images
      .remove(item.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.items.set(this.items().filter((row) => row.id !== item.id));
          this.total.set(Math.max(0, this.total() - 1));
        },
        error: (error: unknown) => {
          const parsed = parseApiError(error);
          if (parsed.errorCode === 'PRINT_IMAGE_IN_USE_001') {
            const uses = printImageUsesOf(parsed.details);
            this.blockedUses.set(uses.length > 0 ? uses : item.in_use);
            return;
          }
          this.uploadError.set(parsed.userMessage);
        },
      });
  }

  editAlt(item: PrintImageItem): void {
    this.altError.set(null);
    this.altDraft.set(item.alt ?? '');
    this.editingAltId.set(item.id);
  }

  cancelAlt(): void {
    this.editingAltId.set(null);
    this.altError.set(null);
  }

  /** Saves the trimmed text (empty clears it) and updates the tile in place. */
  saveAlt(item: PrintImageItem): void {
    if (this.savingAlt()) return;
    const alt = this.altDraft().trim().slice(0, PRINT_IMAGE_ALT_MAX_LENGTH) || null;
    if (alt === (item.alt ?? null)) {
      this.cancelAlt();
      return;
    }
    this.savingAlt.set(true);
    this.images
      .updateAlt(item.id, alt)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (saved) => {
          this.savingAlt.set(false);
          this.items.set(this.items().map((row) => (row.id === saved.id ? saved : row)));
          this.cancelAlt();
        },
        error: (error: unknown) => {
          this.savingAlt.set(false);
          this.altError.set(parseApiError(error).userMessage);
        },
      });
  }

  private query(term: string, page: number, replace: boolean): void {
    this.queries.next({ term, page, replace });
  }
}
