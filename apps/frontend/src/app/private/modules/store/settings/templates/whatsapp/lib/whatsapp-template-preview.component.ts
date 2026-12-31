import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { IconComponent } from '../../../../../../../shared/components';
import {
  WA_TEMPLATE_SPECIAL_LIMITS,
  WaTemplateBindings,
  WaTemplateButton,
  WaTemplateDesign,
  normalizeWaTemplateBindings,
  renderWaTemplateText,
  waAuthenticationBodyText,
  waTemplateFormat,
  waTemplateHeaderFormat,
  waTemplateToken,
} from '../../../../../../../shared/constants/whatsapp-templates';
import { parseWaFormatting, type WaTextSegment } from './whatsapp-text-format';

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

interface PreviewCard {
  format: 'IMAGE' | 'VIDEO';
  url: string;
  text: string;
  /** `text` with WhatsApp's formatting. */
  segments: WaTextSegment[];
  buttons: PreviewButton[];
}

/**
 * WhatsApp-like bubble that renders a template design with its examples.
 * With `thumbnail` it is the same drawing at half size, cropped to the box the
 * parent gives it; `inert` leaves it out of the keyboard and the screen reader.
 */
@Component({
  selector: 'app-wa-template-preview',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.thumbnail]': 'thumbnail()',
    '[attr.inert]': "thumbnail() ? '' : null",
  },
  styles: [
    `
      .chat {
        background: color-mix(in srgb, var(--color-success, #22c55e) 12%, var(--color-surface, #fff));
      }
      .bubble {
        background: var(--color-surface, #fff);
        border: 1px solid var(--color-border, #e5e7eb);
      }
      :host(.thumbnail) {
        display: block;
        overflow: hidden;
      }
      :host(.thumbnail) .chat {
        width: 200%;
        max-width: none;
        min-height: 200%;
        transform: scale(0.5);
        transform-origin: top left;
      }
      :host(.thumbnail) .cards {
        overflow: hidden;
      }
    `,
  ],
  template: `
    <div class="chat rounded-2xl p-3 sm:p-4" role="group" aria-label="Vista previa del mensaje" data-testid="wa-preview">
      <div class="bubble max-w-[320px] rounded-2xl rounded-tl-sm px-3 py-2 shadow-sm">
        @if (media(); as media) {
          @if (media.format === 'IMAGE' && media.url) {
            <img
              class="mb-2 max-h-48 w-full rounded-lg object-cover"
              [attr.loading]="thumbnail() ? 'lazy' : null"
              [src]="media.url"
              [alt]="media.filename || 'Imagen del encabezado'"
              data-testid="wa-preview-image"
            />
          } @else {
            <div
              class="mb-2 flex items-center gap-2 rounded-lg bg-[var(--color-surface-muted)] p-3 text-sm text-[var(--color-text-secondary)]"
              data-testid="wa-preview-media"
            >
              <app-icon [name]="media.icon" [size]="20" class="shrink-0"></app-icon>
              <span class="min-w-0 truncate">{{ media.filename || media.label }}</span>
            </div>
          }
        }
        @if (headerText()) {
          <p class="mb-1 break-words text-sm font-bold text-[var(--color-text-primary)]">{{ headerText() }}</p>
        }
        @if (offer(); as offer) {
          <div class="mb-2 flex items-center gap-2 rounded-lg bg-[var(--color-surface-muted)] p-2" data-testid="wa-preview-offer">
            <app-icon name="timer" [size]="18" class="shrink-0 text-primary"></app-icon>
            <div class="min-w-0">
              <p class="truncate text-sm font-bold text-[var(--color-text-primary)]">{{ offer.title || 'Título de la oferta' }}</p>
              @if (offer.countdown) {
                <p class="text-xs text-[var(--color-text-secondary)]">{{ offer.countdown }}</p>
              }
            </div>
          </div>
        }
        @if (bodyText()) {
          <p class="whitespace-pre-wrap break-words text-sm text-[var(--color-text-primary)]" data-testid="wa-preview-body">@for (segment of bodySegments(); track $index) {<span [class.font-bold]="segment.bold" [class.italic]="segment.italic" [class.line-through]="segment.strike" [class.font-mono]="segment.mono">{{ segment.text }}</span>}</p>
        } @else {
          <p class="text-sm italic text-[var(--color-text-muted)]">El cuerpo del mensaje aparecerá aquí.</p>
        }
        @if (footerText()) {
          <p class="mt-1 break-words text-xs text-[var(--color-text-muted)]">{{ footerText() }}</p>
        }
        <p class="mt-0.5 text-right text-[11px] text-[var(--color-text-muted)]" data-testid="wa-preview-time">{{ time }}</p>
      </div>
      @if (cards().length) {
        <div class="cards mt-2 flex max-w-full gap-2 overflow-x-auto pb-1" data-testid="wa-preview-cards">
          @for (card of cards(); track $index) {
            <div class="bubble flex w-48 shrink-0 flex-col overflow-hidden rounded-2xl shadow-sm">
              @if (card.format === 'IMAGE' && card.url) {
                <img class="h-28 w-full object-cover" [attr.loading]="thumbnail() ? 'lazy' : null" [src]="card.url" alt="Imagen de la tarjeta" />
              } @else {
                <div class="flex h-28 items-center justify-center bg-[var(--color-surface-muted)] text-[var(--color-text-secondary)]">
                  <app-icon [name]="card.format === 'VIDEO' ? 'video' : 'image'" [size]="24"></app-icon>
                </div>
              }
              <p class="whitespace-pre-wrap break-words px-3 py-2 text-xs text-[var(--color-text-primary)]">@if (card.text) {@for (segment of card.segments; track $index) {<span [class.font-bold]="segment.bold" [class.italic]="segment.italic" [class.line-through]="segment.strike" [class.font-mono]="segment.mono">{{ segment.text }}</span>}} @else {Texto de la tarjeta}</p>
              @for (button of card.buttons; track $index) {
                <div class="flex items-center justify-center gap-1 border-t border-[var(--color-border)] px-2 py-1.5 text-xs font-medium text-primary">
                  <app-icon [name]="button.icon" [size]="12"></app-icon>
                  <span class="truncate">{{ button.label }}</span>
                </div>
              }
            </div>
          }
        </div>
      }
      @if (buttons().length) {
        <div class="mt-1 flex max-w-[320px] flex-col gap-1" data-testid="wa-preview-buttons">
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
  /** Tokens of the variables: a bound one shows the token's sample, the rest the example. */
  readonly bindings = input<WaTemplateBindings | string[] | null>(null);
  /** Miniature to recognize the template in a list. */
  readonly thumbnail = input(false);

  private readonly resolved = computed(() => normalizeWaTemplateBindings(this.bindings()));

  private sample(token: string | undefined, example: string): string {
    return (token ? waTemplateToken(token)?.sample : '') || example;
  }

  protected readonly isAuth = computed(
    () => this.design().category === 'AUTHENTICATION' && !!this.design().authentication,
  );

  protected readonly media = computed(() => {
    const header = this.design().header;
    const format = waTemplateHeaderFormat(header);
    if (!header || !format || format === 'TEXT') return null;
    return {
      format,
      url: header.media_url ?? '',
      filename: header.filename ?? '',
      icon: format === 'VIDEO' ? 'video' : format === 'DOCUMENT' ? 'file-text' : 'image',
      label: format === 'VIDEO' ? 'Video' : format === 'DOCUMENT' ? 'Documento' : 'Imagen',
    };
  });

  protected readonly headerText = computed(() => {
    const header = this.design().header;
    if (!header?.text || waTemplateHeaderFormat(header) !== 'TEXT') return '';
    return renderWaTemplateText(header.text, [this.sample(this.resolved().header, header.example ?? '')]);
  });

  protected readonly bodyText = computed(() => {
    const design = this.design();
    if (this.isAuth()) {
      return renderWaTemplateText(waAuthenticationBodyText(design.authentication), ['123456']);
    }
    const body = design.body;
    const bound = this.resolved().body;
    const count = Math.max(body.examples?.length ?? 0, bound.length);
    const values = Array.from({ length: count }, (_, i) =>
      this.sample(bound[i], body.examples?.[i] ?? ''),
    );
    return renderWaTemplateText(body.text ?? '', values);
  });

  /** The body as WhatsApp formats it (`*negrita*`, `_cursiva_`, `~tachado~`, monospace). */
  protected readonly bodySegments = computed(() => parseWaFormatting(this.bodyText()));

  /** Delivery time of the bubble, as the chat shows it. */
  protected readonly time = new Intl.DateTimeFormat('es-CO', { hour: 'numeric', minute: '2-digit' }).format(new Date());

  /** Title and countdown of a limited-time offer (each customer gets their own deadline). */
  protected readonly offer = computed(() => {
    const design = this.design();
    if (waTemplateFormat(design) !== 'LIMITED_TIME_OFFER') return null;
    const offer = design.limited_time_offer;
    const hours =
      this.resolved().offer_expiration_hours ?? WA_TEMPLATE_SPECIAL_LIMITS.OFFER_HOURS_DEFAULT;
    return {
      title: offer?.text ?? '',
      countdown: offer?.has_expiration ? `La oferta termina ${hours} h después de recibir el mensaje` : '',
    };
  });

  protected readonly cards = computed<PreviewCard[]>(() => {
    const design = this.design();
    if (waTemplateFormat(design) !== 'CAROUSEL') return [];
    return (design.carousel?.cards ?? []).map((card, i) => {
      const bound = this.resolved().cards?.[i]?.body ?? [];
      const examples = card.body?.examples ?? [];
      const values = Array.from({ length: Math.max(examples.length, bound.length) }, (_, j) =>
        this.sample(bound[j], examples[j] ?? ''),
      );
      const text = renderWaTemplateText(card.body?.text ?? '', values);
      return {
        format: waTemplateHeaderFormat(card.header) === 'VIDEO' ? 'VIDEO' : 'IMAGE',
        url: card.header?.media_url ?? '',
        text,
        segments: parseWaFormatting(text),
        buttons: (card.buttons ?? []).map((button) => ({
          icon: BUTTON_ICONS[button.type],
          label: button.text || 'Botón',
        })),
      };
    });
  });

  protected readonly footerText = computed(() =>
    this.isAuth() ? '' : (this.design().footer?.text ?? ''),
  );

  protected readonly buttons = computed<PreviewButton[]>(() => {
    const design = this.design();
    if (this.isAuth()) {
      return [{ icon: 'copy', label: design.authentication?.button_text || 'Copiar código' }];
    }
    return design.buttons.map((button) => ({
      icon: BUTTON_ICONS[button.type],
      label:
        button.type === 'COPY_CODE'
          ? 'Copiar código'
          : button.text || 'Botón',
    }));
  });
}
