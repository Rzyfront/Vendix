import { Component, effect, inject, input, output, signal, untracked, viewChild, ElementRef } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  DialogService,
  IconComponent,
  SpinnerComponent,
  ToastService,
} from '../../../../../../shared/components';
import { DocumentViewerComponent, documentViewerKind } from '../../../../../../shared/components/record-documents/document-viewer.component';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmService } from '../shared/crm.service';
import { CrmOpportunityAttachment, personName } from '../shared/crm.interface';
import { escapeHtml, formatDateTime } from '../shared/crm.utils';

/** 10 MB, same cap the backend enforces. */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
/** Same extensions the backend allow-list takes (`ALLOWED_ATTACHMENTS`): no HEIC or other images. */
export const ATTACHMENT_EXTENSIONS = [
  'jpg', 'jpeg', 'png', 'webp', 'gif', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'ppt', 'pptx', 'txt',
] as const;
export const ATTACHMENT_ACCEPT = ATTACHMENT_EXTENSIONS.map((ext) => `.${ext}`).join(',');

function hasAllowedExtension(name: string): boolean {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return false;
  return (ATTACHMENT_EXTENSIONS as readonly string[]).includes(name.slice(dot + 1).toLowerCase());
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Attachments of one opportunity: list (signed URLs), upload, open in the
 * shared viewer and delete (only with `canManage`). Emits `changed` after an
 * upload or delete so the board re-reads its counters.
 */
@Component({
  selector: 'app-crm-opportunity-attachments',
  standalone: true,
  imports: [ButtonComponent, IconComponent, SpinnerComponent, DocumentViewerComponent],
  template: `
    <div class="mb-3 flex items-center justify-between gap-2">
      <h3 id="opp-attachments" class="flex items-center gap-2 text-sm font-semibold text-[var(--color-text-primary)]">
        <app-icon name="paperclip" [size]="16"></app-icon> Adjuntos
      </h3>
      @if (canManage()) {
        <app-button variant="outline" size="sm" [loading]="uploading()" (clicked)="fileInput()?.nativeElement?.click()">
          <app-icon slot="icon" name="upload" [size]="14"></app-icon> Subir archivo
        </app-button>
        <input
          #fileInput
          type="file"
          class="hidden"
          data-testid="attachment-input"
          [accept]="accept"
          (change)="onFileChange($event)"
        />
      }
    </div>
    @if (loading()) {
      <div class="flex justify-center py-4"><app-spinner></app-spinner></div>
    } @else if (error(); as message) {
      <p class="text-sm text-[var(--color-text-secondary)]">{{ message }}</p>
    } @else {
      <ul class="flex flex-col gap-2" role="list">
        @for (item of items(); track item.id) {
          <li
            data-testid="attachment"
            class="flex items-center gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-background)] p-2"
          >
            <app-icon name="file-text" [size]="18"></app-icon>
            <div class="min-w-0 flex-1">
              <p class="truncate text-sm font-medium text-[var(--color-text-primary)]">{{ item.file_name }}</p>
              <p class="text-xs text-[var(--color-text-secondary)]">
                {{ size(item.size_bytes) }} · {{ dateTime(item.created_at) }}
                @if (name(item.uploaded_by); as who) { · {{ who }} }
              </p>
            </div>
            @if (item.url) {
              <button
                type="button"
                data-testid="attachment-open"
                class="inline-flex h-11 w-11 items-center justify-center rounded-md hover:bg-primary/10"
                [attr.aria-label]="'Abrir ' + item.file_name"
                (click)="view(item)"
              >
                <app-icon name="eye" [size]="16"></app-icon>
              </button>
              <a
                data-testid="attachment-download"
                class="inline-flex h-11 w-11 items-center justify-center rounded-md hover:bg-primary/10"
                [href]="item.url"
                [attr.download]="item.file_name"
                [attr.aria-label]="'Descargar ' + item.file_name"
              >
                <app-icon name="download" [size]="16"></app-icon>
              </a>
            }
            @if (canManage()) {
              <button
                type="button"
                data-testid="attachment-delete"
                class="inline-flex h-11 w-11 items-center justify-center rounded-md text-[var(--color-error)] hover:bg-[var(--color-error-light)]"
                [attr.aria-label]="'Eliminar ' + item.file_name"
                (click)="remove(item)"
              >
                <app-icon name="trash-2" [size]="16"></app-icon>
              </button>
            }
          </li>
        } @empty {
          <li class="text-sm text-[var(--color-text-muted)]">Sin adjuntos.</li>
        }
      </ul>
    }
    <app-document-viewer
      [isOpen]="viewerOpen()"
      (isOpenChange)="viewerOpen.set($event)"
      [url]="viewing()?.url ?? ''"
      [mimeType]="viewing()?.mime_type ?? null"
      [name]="viewing()?.file_name ?? ''"
    ></app-document-viewer>
  `,
})
export class OpportunityAttachmentsComponent {
  private readonly crm = inject(CrmService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);

  readonly opportunityId = input<number | null>(null);
  readonly canManage = input(false);
  /** An attachment was uploaded or deleted. */
  readonly changed = output<void>();

  protected readonly fileInput = viewChild<ElementRef<HTMLInputElement>>('fileInput');
  protected readonly items = signal<CrmOpportunityAttachment[]>([]);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly uploading = signal(false);
  protected readonly viewing = signal<CrmOpportunityAttachment | null>(null);
  protected readonly viewerOpen = signal(false);

  protected readonly accept = ATTACHMENT_ACCEPT;
  protected readonly size = formatSize;
  protected readonly dateTime = formatDateTime;
  protected readonly name = personName;

  private request = 0;

  constructor() {
    effect(() => {
      const id = this.opportunityId();
      untracked(() => {
        if (id) void this.load(id);
        else this.items.set([]);
      });
    });
  }

  private async load(id: number): Promise<void> {
    const request = ++this.request;
    this.loading.set(true);
    this.error.set(null);
    try {
      const rows = await firstValueFrom(this.crm.opportunityAttachments(id));
      if (request === this.request) this.items.set(rows);
    } catch (error) {
      if (request !== this.request) return;
      this.items.set([]);
      this.error.set(parseApiError(error).userMessage);
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }

  view(item: CrmOpportunityAttachment): void {
    if (!item.url) return;
    if (documentViewerKind(item.mime_type, item.file_name) === 'other') {
      window.open(item.url, '_blank', 'noopener');
      return;
    }
    this.viewing.set(item);
    this.viewerOpen.set(true);
  }

  onFileChange(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (file) void this.upload(file);
  }

  async upload(file: File): Promise<void> {
    const id = this.opportunityId();
    if (!id || this.uploading()) return;
    if (file.size > ATTACHMENT_MAX_BYTES) {
      this.toast.error('El archivo supera el máximo de 10 MB.');
      return;
    }
    if (!hasAllowedExtension(file.name)) {
      this.toast.error('Tipo de archivo no permitido. Usa imágenes JPG, PNG, WebP o GIF, PDF, Word, Excel, PowerPoint, CSV o TXT.');
      return;
    }
    this.uploading.set(true);
    try {
      await firstValueFrom(this.crm.uploadOpportunityAttachment(id, file));
      this.toast.success('Archivo adjuntado');
      // The user may have opened another opportunity meanwhile: never paint its list with this one.
      if (id === this.opportunityId()) await this.load(id);
      this.changed.emit();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.uploading.set(false);
    }
  }

  async remove(item: CrmOpportunityAttachment): Promise<void> {
    const id = this.opportunityId();
    if (!id) return;
    const confirmed = await this.dialog.confirm({
      title: 'Eliminar adjunto',
      message: `¿Eliminar "${escapeHtml(item.file_name)}"? Esta acción no se puede deshacer.`,
      confirmText: 'Eliminar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    try {
      await firstValueFrom(this.crm.deleteOpportunityAttachment(id, item.id));
      this.items.update((list) => list.filter((row) => row.id !== item.id));
      this.toast.success('Adjunto eliminado');
      this.changed.emit();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }
}
