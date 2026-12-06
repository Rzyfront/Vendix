import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { IconComponent } from '../../../../../../shared/components';
import {
  WaTemplateButton,
  WaTemplateDesign,
  renderWaTemplateText,
} from '../../../../../../shared/constants/whatsapp-templates';

const BUTTON_ICONS: Record<WaTemplateButton['type'], string> = {
  QUICK_REPLY: 'corner-down-left',
  URL: 'external-link',
  PHONE_NUMBER: 'phone',
  COPY_CODE: 'copy',
};

interface PreviewButton {
  icon: string;
  label: string;
}

/** WhatsApp-like bubble that renders a template design with its examples. */
@Component({
  selector: 'app-wa-template-preview',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    `
      .chat {
        background: color-mix(in srgb, var(--color-success, #22c55e) 12%, var(--color-surface, #fff));
      }
      .bubble {
        background: var(--color-surface, #fff);
        border: 1px solid var(--color-border, #e5e7eb);
      }
    `,
  ],
  template: `
    <div class="chat rounded-2xl p-3 sm:p-4" aria-label="Vista previa del mensaje">
      <div class="bubble max-w-[320px] rounded-2xl rounded-tl-sm px-3 py-2 shadow-sm">
        @if (headerText()) {
          <p class="mb-1 break-words text-sm font-bold text-[var(--color-text-primary)]">{{ headerText() }}</p>
        }
        @if (bodyText()) {
          <p class="whitespace-pre-wrap break-words text-sm text-[var(--color-text-primary)]">{{ bodyText() }}</p>
        } @else {
          <p class="text-sm italic text-[var(--color-text-muted)]">El cuerpo del mensaje aparecerá aquí.</p>
        }
        @if (footerText()) {
          <p class="mt-1 break-words text-xs text-[var(--color-text-muted)]">{{ footerText() }}</p>
        }
      </div>
      @if (buttons().length) {
        <div class="mt-1 flex max-w-[320px] flex-col gap-1">
          @for (button of buttons(); track $index) {
            <div
              class="bubble flex items-center justify-center gap-2 rounded-xl px-3 py-2 text-sm font-medium text-primary shadow-sm"
            >
              <app-icon [name]="button.icon" [size]="14"></app-icon>
              <span class="truncate">{{ button.label }}</span>
            </div>
          }
        </div>
      }
    </div>
  `,
})
export class WhatsappTemplatePreviewComponent {
  readonly design = input.required<WaTemplateDesign>();

  protected readonly headerText = computed(() => {
    const header = this.design().header;
    return header?.text ? renderWaTemplateText(header.text, [header.example ?? '']) : '';
  });

  protected readonly bodyText = computed(() => {
    const body = this.design().body;
    return renderWaTemplateText(body.text ?? '', body.examples ?? []);
  });

  protected readonly footerText = computed(() => this.design().footer?.text ?? '');

  protected readonly buttons = computed<PreviewButton[]>(() =>
    this.design().buttons.map((button) => ({
      icon: BUTTON_ICONS[button.type],
      label:
        button.type === 'COPY_CODE'
          ? 'Copiar código'
          : button.text || 'Botón',
    })),
  );
}
