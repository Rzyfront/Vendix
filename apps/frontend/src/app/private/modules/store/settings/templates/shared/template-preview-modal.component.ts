import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  model,
  signal,
  untracked,
} from '@angular/core';
import { DomSanitizer } from '@angular/platform-browser';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import type {
  WaTemplateBindings,
  WaTemplateDesign,
} from '../../../../../../shared/constants/whatsapp-templates';
import { MmToPxService } from '../../../../../../shared/services/print/mm-to-px.service';
import { WhatsappTemplatePreviewComponent } from '../../../customers/crm/whatsapp-templates/whatsapp-template-preview.component';

/** Rendered HTML of the backend (print or email), shown as is in a sandboxed frame. */
export interface TemplateHtmlPreview {
  kind: 'html';
  html: string;
  /** Paper width for print; omitted for email (desktop/mobile toggle). */
  widthMm?: number;
  /** Email subject, shown above the body. */
  subject?: string;
  /** Email preheader (the preview line inboxes show next to the subject). */
  preheader?: string;
  note?: string;
}

export interface TemplateWhatsappPreview {
  kind: 'whatsapp';
  design: WaTemplateDesign;
  bindings: WaTemplateBindings;
  note?: string;
}

export type TemplatePreviewContent = TemplateHtmlPreview | TemplateWhatsappPreview;

export interface TemplatePreviewRequest {
  title: string;
  subtitle?: string;
  /** Called on open and on «Reintentar». */
  load: () => Promise<TemplatePreviewContent>;
}

const EMAIL_WIDTH = { desktop: 600, mobile: 375 } as const;

/**
 * QUI-1199 (S5) · «Vista previa» of a card. It shows what the backend
 * renders with the same engine that prints or sends (no second renderer in
 * the browser): print at paper width, email as desktop or mobile, WhatsApp as
 * a chat bubble. Loading, error with retry, and the content.
 */
@Component({
  selector: 'app-template-preview-modal',
  standalone: true,
  imports: [ButtonComponent, EmptyStateComponent, IconComponent, ModalComponent, WhatsappTemplatePreviewComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="request()?.title ?? 'Vista previa'"
      [subtitle]="request()?.subtitle ?? ''"
      size="lg"
      [fullScreenOnMobile]="true"
    >
      <div class="flex min-h-[320px] flex-col items-center gap-3" data-testid="template-preview">
        @if (loading()) {
          <div class="flex flex-1 flex-col items-center justify-center gap-2 py-16 text-text-secondary" role="status">
            <app-icon name="loader-2" [size]="24" [spin]="true" />
            <span class="text-sm">Preparando la vista previa…</span>
          </div>
        } @else if (error()) {
          <app-empty-state
            mode="error"
            icon="alert-triangle"
            title="No pudimos mostrar la vista previa"
            [description]="error()"
            [showActionButton]="false"
            (retry)="load()"
          />
        } @else if (content(); as preview) {
          @if (preview.kind === 'html') {
            @if (preview.subject !== undefined) {
              <div class="flex w-full flex-wrap items-center justify-between gap-2">
                <p class="min-w-0 truncate text-sm text-text-secondary">
                  <span class="font-medium text-text-primary">Asunto:</span>
                  {{ preview.subject || 'Sin asunto' }}
                </p>
                <div class="flex rounded-xl border border-border p-0.5" role="group" aria-label="Tamaño de pantalla">
                  <app-button
                    size="sm"
                    [variant]="device() === 'desktop' ? 'primary' : 'ghost'"
                    [ariaPressed]="device() === 'desktop'"
                    (clicked)="device.set('desktop')"
                  >
                    <app-icon slot="icon" name="monitor" [size]="14" />
                    Escritorio
                  </app-button>
                  <app-button
                    size="sm"
                    [variant]="device() === 'mobile' ? 'primary' : 'ghost'"
                    [ariaPressed]="device() === 'mobile'"
                    (clicked)="device.set('mobile')"
                  >
                    <app-icon slot="icon" name="smartphone" [size]="14" />
                    Celular
                  </app-button>
                </div>
              </div>
            }
            @if (preview.subject !== undefined && preview.preheader) {
              <p class="w-full truncate text-sm text-text-secondary" data-testid="template-preview-preheader">
                <span class="font-medium text-text-primary">Prevista:</span>
                {{ preview.preheader }}
              </p>
            }
            <div class="flex w-full justify-center overflow-auto rounded-xl bg-surface-secondary p-3">
              <iframe
                [title]="request()?.title ?? 'Vista previa'"
                sandbox=""
                class="h-[65vh] max-w-full rounded-xl border border-border bg-white shadow-2xs"
                [style.width.px]="frameWidth()"
                [srcdoc]="frameDocument()"
              ></iframe>
            </div>
          } @else {
            <div class="w-full max-w-sm">
              <app-wa-template-preview [design]="preview.design" [bindings]="preview.bindings" />
            </div>
          }
          @if (preview.note) {
            <p class="text-center text-xs text-text-secondary">{{ preview.note }}</p>
          }
        }
      </div>
    </app-modal>
  `,
})
export class TemplatePreviewModalComponent {
  private readonly sanitizer = inject(DomSanitizer);
  private readonly mmToPx = inject(MmToPxService);

  readonly isOpen = model(false);
  readonly request = input<TemplatePreviewRequest | null>(null);

  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly content = signal<TemplatePreviewContent | null>(null);
  protected readonly device = signal<'desktop' | 'mobile'>('desktop');

  protected readonly frameWidth = computed(() => {
    const preview = this.content();
    if (preview?.kind !== 'html') return 0;
    if (preview.widthMm) return Math.round(this.mmToPx.mmToPx(preview.widthMm));
    return EMAIL_WIDTH[this.device()];
  });

  /** The backend already sanitized it; the frame has no scripts nor same origin. */
  protected readonly frameDocument = computed(() => {
    const preview = this.content();
    return this.sanitizer.bypassSecurityTrustHtml(preview?.kind === 'html' ? preview.html : '');
  });

  constructor() {
    effect(() => {
      if (this.isOpen() && this.request()) untracked(() => void this.load());
    });
  }

  async load(): Promise<void> {
    const request = this.request();
    if (!request) return;
    this.loading.set(true);
    this.error.set(null);
    this.content.set(null);
    try {
      const content = await request.load();
      // A newer request may have replaced this one while it loaded.
      if (this.request() === request) this.content.set(content);
    } catch (error) {
      if (this.request() === request) this.error.set(parseApiError(error).userMessage);
    } finally {
      if (this.request() === request) this.loading.set(false);
    }
  }
}
