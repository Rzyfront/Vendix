import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { DomSanitizer } from '@angular/platform-browser';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import type { EmailTemplatePreview } from './lib/email-templates.interface';

export type EmailPreviewDevice = 'desktop' | 'mobile';

/** Widths of the preview: a desktop client renders 600 px, a phone 375 px (S6). */
export const EMAIL_PREVIEW_WIDTH: Readonly<Record<EmailPreviewDevice, number>> = {
  desktop: 600,
  mobile: 375,
};

/** Logical height of the preview frame; it is scaled together with its width. */
const PREVIEW_FRAME_MIN_HEIGHT = 480;
const PREVIEW_FRAME_VIEWPORT_RATIO = 0.7;

/**
 * Scale that makes a preview `width` px wide fit the `available` px of its
 * column (H4, D104): never enlarges, rounds down to whole percent so the
 * scaled frame never overflows by a fraction, and stays at 1 until the column
 * has been measured.
 */
export function emailPreviewScale(available: number, width: number): number {
  if (!(available > 0) || !(width > 0)) return 1;
  return Math.min(1, Math.floor((available / width) * 100) / 100);
}

/**
 * QUI-1199 (S6) · Preview column of the email editor: device switch
 * (Escritorio 600 px / Celular 375 px), the inbox line (subject and
 * preheader) and the rendered email in a sandboxed frame, scaled to the width
 * of the column (D104) so nothing scrolls sideways.
 *
 * The page owns the render request; this pane only shows its result.
 *
 * r5 H14 · Every render replaces the `srcdoc`, which reloads the frame at the
 * top. The frame is sandboxed WITHOUT `allow-scripts` (nothing in the email
 * runs) and with `allow-same-origin` only so the pane can read and put back
 * the scroll of the email; a new render opens where the person was reading.
 */
@Component({
  selector: 'app-email-preview-pane',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-wrap items-center justify-between gap-2">
      <span class="text-xs font-medium text-text-secondary">
        Vista previa
        <span class="font-normal" data-testid="email-preview-size">· {{ previewSizeLabel() }}</span>
      </span>
      <div class="flex rounded-xl border border-border p-0.5" role="group" aria-label="Tamaño de la vista previa">
        @for (option of devices; track option.id) {
          <app-button
            size="sm"
            [variant]="device() === option.id ? 'primary' : 'ghost'"
            [ariaPressed]="device() === option.id"
            [attr.data-testid]="'email-preview-' + option.id"
            (clicked)="device.set(option.id)"
          >
            <app-icon slot="icon" [name]="option.icon" [size]="14" />
            {{ option.label }}
          </app-button>
        }
      </div>
    </div>

    <div class="flex flex-col overflow-hidden rounded-2xl border border-border bg-surface-secondary">
      <div class="flex items-start gap-3 border-b border-border bg-surface px-3 py-2.5" data-testid="email-preview-inbox">
        <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary" aria-hidden="true">
          <app-icon name="mail" [size]="15" />
        </span>
        <div class="min-w-0 flex-1">
          <p class="truncate text-sm font-semibold text-text-primary" data-testid="email-preview-subject">
            {{ preview()?.subject || 'Sin asunto' }}
          </p>
          <p class="truncate text-xs text-text-secondary" data-testid="email-preview-preheader">
            {{ preview()?.preheader || 'Sin prevista: la bandeja mostrará el comienzo del correo.' }}
          </p>
        </div>
      </div>

      @if (error(); as message) {
        <div class="flex flex-col items-center gap-2 p-6 text-center text-sm text-text-secondary" role="alert" data-testid="email-preview-error">
          <app-icon name="alert-triangle" [size]="20" class="text-warning" />
          <p>{{ message }}</p>
          <app-button size="sm" variant="outline" (clicked)="retry.emit()">
            <app-icon slot="icon" name="refresh-cw" [size]="14" />
            Reintentar
          </app-button>
        </div>
      } @else if (!hasContent()) {
        <div class="flex flex-col items-center gap-2 p-6 text-center text-sm text-text-secondary" data-testid="email-preview-empty">
          <app-icon name="layout-template" [size]="20" />
          <p>{{ emptyMessage() }}</p>
        </div>
      } @else if (!preview()) {
        <div class="flex h-[60vh] items-center justify-center text-text-secondary" role="status" aria-label="Cargando la vista previa">
          <app-icon name="loader-2" [size]="22" [spin]="true" />
        </div>
      } @else {
        <div #previewBox class="relative overflow-hidden p-3" data-testid="email-preview-box">
          <!-- Takes the scaled size, so nothing overlaps and nothing scrolls sideways. -->
          <div
            class="mx-auto"
            [style.width.px]="scaledWidth()"
            [style.height.px]="scaledHeight()"
            data-testid="email-preview-scaled"
          >
            <iframe
              title="Vista previa del correo"
              sandbox="allow-same-origin"
              class="block origin-top-left rounded-xl border border-border bg-white"
              data-testid="email-preview-frame"
              [style.width.px]="previewWidth()"
              [style.height.px]="frameHeight()"
              [style.transform]="'scale(' + previewScale() + ')'"
              [srcdoc]="previewDocument()"
              (load)="onFrameLoad($event)"
            ></iframe>
          </div>
          @if (loading()) {
            <span class="absolute right-5 top-5 text-text-secondary" role="status" aria-label="Actualizando la vista previa">
              <app-icon name="loader-2" [size]="16" [spin]="true" />
            </span>
          }
        </div>
      }
    </div>
  `,
  host: { class: 'flex flex-col gap-2' },
})
export class EmailPreviewPaneComponent {
  private readonly sanitizer = inject(DomSanitizer);
  private readonly document = inject(DOCUMENT);
  private readonly previewBox = viewChild<ElementRef<HTMLElement>>('previewBox');

  /** Backend render (the same renderer the sends use); null while it loads. */
  readonly preview = input<EmailTemplatePreview | null>(null);
  /** A newer render is on its way; the current one stays on screen. */
  readonly loading = input(false);
  readonly error = input<string | null>(null);
  /** Whether the email has any content to render. */
  readonly hasContent = input(false);
  readonly emptyMessage = input('El correo aún no tiene contenido.');
  /** «Reintentar» after a failed render. */
  readonly retry = output<void>();

  protected readonly devices: ReadonlyArray<{ id: EmailPreviewDevice; label: string; icon: string }> = [
    { id: 'desktop', label: 'Escritorio', icon: 'monitor' },
    { id: 'mobile', label: 'Celular', icon: 'smartphone' },
  ];
  readonly device = signal<EmailPreviewDevice>('desktop');

  readonly previewWidth = computed(() => EMAIL_PREVIEW_WIDTH[this.device()]);
  /** Width of the preview column (measured), 0 until the first measure. */
  private readonly availableWidth = signal(0);
  private readonly viewportHeight = signal(0);
  readonly previewScale = computed(() => emailPreviewScale(this.availableWidth(), this.previewWidth()));
  protected readonly frameHeight = computed(() =>
    Math.max(PREVIEW_FRAME_MIN_HEIGHT, Math.round(this.viewportHeight() * PREVIEW_FRAME_VIEWPORT_RATIO)),
  );
  protected readonly scaledWidth = computed(() => Math.round(this.previewWidth() * this.previewScale()));
  protected readonly scaledHeight = computed(() => Math.round(this.frameHeight() * this.previewScale()));
  /** «600 px» and, only when the column is narrower, «600 px al 80 %». */
  protected readonly previewSizeLabel = computed(() => {
    const scale = this.previewScale();
    const width = `${this.previewWidth()} px`;
    return scale < 1 ? `${width} al ${Math.round(scale * 100)} %` : width;
  });
  protected readonly previewDocument = computed(() =>
    this.sanitizer.bypassSecurityTrustHtml(this.preview()?.body_html ?? ''),
  );

  /** Scroll of the email in the frame (r5 H14); a new render starts there. */
  private scrollY = 0;

  /** Puts the email back where it was and follows its scroll. */
  protected onFrameLoad(event: Event): void {
    const win = (event.target as HTMLIFrameElement | null)?.contentWindow;
    if (!win) return;
    if (this.scrollY > 0) win.scrollTo(0, this.scrollY);
    win.addEventListener('scroll', () => (this.scrollY = win.scrollY), { passive: true });
  }

  constructor() {
    // H4 (D104): the preview scales to the width of its column; the observer
    // follows the box (it only exists once there is a preview) and is released
    // with it and with the pane.
    effect((onCleanup) => {
      const box = this.previewBox()?.nativeElement;
      if (!box || typeof ResizeObserver === 'undefined') return;
      const measure = (width: number) => {
        this.availableWidth.set(width);
        this.viewportHeight.set(this.document.defaultView?.innerHeight ?? 0);
      };
      const style = this.document.defaultView?.getComputedStyle(box);
      untracked(() =>
        measure(box.clientWidth - (parseFloat(style?.paddingLeft ?? '0') || 0) - (parseFloat(style?.paddingRight ?? '0') || 0)),
      );
      const observer = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width;
        if (width !== undefined) measure(width);
      });
      observer.observe(box);
      onCleanup(() => observer.disconnect());
    });
  }
}
