import { Component, computed, inject, input, output, signal } from '@angular/core';
import { IconComponent, ToastService } from '../../../../../../../shared/components';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { formatPanelDateTime } from '../../../../../../../shared/utils/date.util';
import { CrmAutomaticBadgeComponent } from '../../shared/crm-automatic-badge.component';
import { MessageCampaignComponent } from './message-campaign.component';
import { CrmEmailsService } from '../crm-emails.service';
import { CrmEmailAttachment, CrmMessage } from '../crm-inbox.interface';
import {
  EMAIL_ORIGIN_META,
  EMAIL_STATUS_TONE_CLASS,
  emailOriginLabel,
  emailTemplateLabel,
  emailStatusMeta,
  formatBytes,
  isFailedEmail,
  personName,
  emailSubjectLabel,
} from '../crm-inbox.utils';

/**
 * Email bubble of the conversation thread (QUI-1198): subject, origin,
 * template, delivery state and attachments. Automatic emails carry the
 * «Automático» badge so they read apart from what an advisor wrote.
 */
@Component({
  selector: 'app-crm-email-message-card',
  standalone: true,
  imports: [IconComponent, CrmAutomaticBadgeComponent, MessageCampaignComponent],
  template: `
    @let m = message();
    <article
      class="w-full max-w-sm rounded-2xl border px-3 py-2 sm:max-w-md"
      [class]="containerClass()"
      [attr.aria-label]="ariaLabel()"
    >
      <div class="flex flex-wrap items-center gap-1.5">
        @if (m.is_automatic) {
          <app-crm-automatic-badge></app-crm-automatic-badge>
        }
        @if (originLabel() && !m.campaign) {
          <span
            class="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary-on-tint"
          >
            <app-icon [name]="originIcon()" [size]="12"></app-icon>
            <span class="truncate">{{ originLabel() }}</span>
          </span>
        }
        @if (m.direction === 'inbound') {
          <span
            class="inline-flex items-center gap-1 text-xs font-semibold text-text-secondary"
          >
            <app-icon name="mail" [size]="12"></app-icon>
            Respuesta del cliente
          </span>
        }
      </div>

      @if (m.campaign; as campaign) {
        <app-crm-message-campaign class="mt-1" [campaign]="campaign"></app-crm-message-campaign>
      }

      <p
        class="mt-1 flex items-start gap-1 break-words text-sm font-semibold text-text-primary"
      >
        <app-icon name="mail" [size]="14" class="mt-0.5 shrink-0"></app-icon>
        <span class="min-w-0">{{ subject() }}</span>
      </p>

      @if (m.direction === 'inbound' && m.from_address) {
        <p class="mt-0.5 truncate text-xs text-text-secondary">
          De: {{ m.from_address }}
        </p>
      }
      @if (m.direction === 'inbound' && m.sender_verified === false) {
        <p
          class="mt-1 inline-flex max-w-full items-start gap-1 rounded-xl border border-warning bg-warning-light px-2 py-1 text-xs font-semibold text-text-primary"
          role="note"
        >
          <app-icon name="shield-alert" [size]="12" class="mt-0.5 shrink-0 text-warning"></app-icon>
          <span>
            Remitente no verificado: confirma con el cliente antes de actuar sobre este
            mensaje.
          </span>
        </p>
      }
      @if (templateLabel(); as label) {
        <p
          class="mt-0.5 inline-flex max-w-full items-center gap-1 text-xs text-text-secondary"
        >
          <app-icon name="file-text" [size]="12" class="shrink-0"></app-icon>
          <span class="truncate">{{ label }}</span>
        </p>
      }

      @if (m.body) {
        <p
          class="mt-1 whitespace-pre-wrap break-words text-sm text-text-primary"
          [class.line-clamp-3]="clamped()"
          data-testid="email-card-body"
        >
          {{ m.body }}
        </p>
        @if (canExpand()) {
          <button
            type="button"
            class="mt-1 inline-flex min-h-8 items-center gap-1 text-xs font-semibold text-primary hover:underline"
            [attr.aria-expanded]="expanded()"
            data-testid="email-card-toggle"
            (click)="expanded.set(!expanded())"
          >
            <app-icon [name]="expanded() ? 'chevron-up' : 'chevron-down'" [size]="12"></app-icon>
            {{ expanded() ? 'Ver menos' : 'Ver más' }}
          </button>
        }
      }

      @if (m.content_protected) {
        <p
          class="mt-1 inline-flex items-center gap-1 text-xs text-text-secondary"
        >
          <app-icon name="lock" [size]="12"></app-icon>
          Contenido protegido: solo se guardó el registro del envío.
        </p>
      }

      @if (files().length > 0) {
        <ul class="mt-2 flex flex-col gap-1" aria-label="Adjuntos">
          @for (file of files(); track file.id) {
            <li>
              <button
                type="button"
                class="inline-flex min-h-8 max-w-full items-center gap-1 rounded-xl border border-border bg-surface px-2 py-1 text-left text-xs font-semibold text-primary hover:bg-primary/5 disabled:opacity-60"
                [disabled]="m.content_protected || !file.available || downloading() === file.id"
                [attr.aria-label]="'Descargar ' + file.filename + (file.description ? ': ' + file.description : '')"
                (click)="download(file)"
              >
                <app-icon
                  [name]="downloading() === file.id ? 'loader-2' : 'paperclip'"
                  [spin]="downloading() === file.id"
                  [size]="12"
                  class="shrink-0"
                ></app-icon>
                <span class="truncate">{{ file.filename }}</span>
                @if (!file.available) {
                  <span class="shrink-0 font-normal text-text-secondary">
                    No disponible
                  </span>
                } @else if (size(file)) {
                  <span class="shrink-0 font-normal text-text-secondary">
                    {{ size(file) }}
                  </span>
                }
              </button>
              @if (file.description) {
                <p
                  class="mt-0.5 px-2 text-xs text-text-secondary"
                  data-testid="email-attachment-description"
                >
                  {{ file.description }}
                </p>
              }
            </li>
          }
        </ul>
      }

      @if (failed() && m.status_reason) {
        <p class="mt-1 flex items-start gap-1 text-xs text-error">
          <app-icon name="alert-triangle" [size]="12" class="mt-0.5 shrink-0"></app-icon>
          <span>{{ m.status_reason }}</span>
        </p>
      }

      <div
        class="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary"
      >
        @if (m.direction === 'outbound') {
          <button
            type="button"
            class="inline-flex h-8 items-center gap-1 rounded-full border border-border bg-surface px-3 font-semibold text-primary hover:bg-primary/5"
            (click)="open.emit(m.id)"
          >
            <app-icon name="eye" [size]="12"></app-icon>
            Ver correo
          </button>
        }
        <span class="ml-auto inline-flex flex-wrap items-center justify-end gap-1">
          @if (m.direction === 'outbound' && m.sent_by && !m.campaign) {
            <span class="truncate">{{ author() }} ·</span>
          }
          <span>{{ time() }}</span>
          @if (m.direction === 'outbound') {
            <span
              class="inline-flex items-center gap-0.5 rounded-full border px-1.5 py-0.5 font-semibold"
              [class]="statusClass()"
            >
              <app-icon [name]="status().icon" [size]="12"></app-icon>
              {{ status().label }}
            </span>
          }
        </span>
      </div>
    </article>
  `,
})
export class EmailMessageCardComponent {
  private readonly emails = inject(CrmEmailsService);
  private readonly toast = inject(ToastService);
  private readonly settings = inject(StoreSettingsFacade);

  readonly message = input.required<CrmMessage>();
  /** Opens the email detail (preview, history and resend). */
  readonly open = output<number>();

  protected readonly downloading = signal<number | null>(null);
  /**
   * A customer reply has no detail view (only outbound emails open «Ver
   * correo»), so its full text must be readable in the card (r9 H1).
   */
  protected readonly expanded = signal(false);
  protected readonly canExpand = computed(() => {
    const m = this.message();
    return m.direction === 'inbound' && isLongEmailBody(m.body);
  });
  protected readonly clamped = computed(() => !(this.canExpand() && this.expanded()));

  protected readonly status = computed(() => emailStatusMeta(this.message().status));
  /** «Sin asunto» like the detail and «Correos enviados» (r6 H13). */
  protected readonly subject = computed(() => emailSubjectLabel(this.message().subject));
  protected readonly failed = computed(() => isFailedEmail(this.message().status));
  protected readonly originLabel = computed(() =>
    emailOriginLabel(this.message().origin, this.message().origin_name),
  );
  protected readonly templateLabel = computed(() =>
    emailTemplateLabel(this.message().template_key, this.message().notice_label),
  );
  protected readonly originIcon = computed(() => {
    const origin = this.message().origin;
    return origin ? EMAIL_ORIGIN_META[origin]?.icon ?? 'mail' : 'mail';
  });
  /** Inline images belong to the preview, not to the attachment list. */
  protected readonly files = computed(() =>
    (this.message().attachments ?? []).filter((file) => !file.inline),
  );
  protected readonly author = computed(
    () => personName(this.message().sent_by) || 'Equipo',
  );
  /**
   * Same instant and timezone as the detail, «Correos enviados» and the
   * customer profile (r5 H11): when it left (`sent_at`), in the store's zone.
   */
  protected readonly time = computed(() => {
    const m = this.message();
    return formatPanelDateTime(m.sent_at ?? m.created_at, this.settings.timezone());
  });
  protected readonly statusClass = computed(
    () => EMAIL_STATUS_TONE_CLASS[this.status().tone],
  );
  protected readonly containerClass = computed(() => {
    const m = this.message();
    if (m.direction === 'inbound') return 'border-border bg-surface';
    if (this.failed()) return 'border-error/25 bg-error/10';
    return m.is_automatic
      ? 'border-border bg-surface-secondary'
      : 'border-primary/25 bg-primary/10';
  });
  protected readonly ariaLabel = computed(() => {
    const m = this.message();
    const kind = m.direction === 'inbound' ? 'Correo recibido' : 'Correo enviado';
    return `${kind}: ${m.subject || 'sin asunto'}`;
  });

  protected size(file: CrmEmailAttachment): string {
    return formatBytes(file.size_bytes);
  }

  protected async download(file: CrmEmailAttachment): Promise<void> {
    if (this.downloading() !== null || !file.available) return;
    this.downloading.set(file.id);
    try {
      await this.emails.downloadAttachment(this.message().id, file.id);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.downloading.set(null);
    }
  }
}

/** More than 3 lines or roughly 3 lines of text in the card width. */
const LONG_BODY_LINES = 3;
const LONG_BODY_CHARS = 180;
export function isLongEmailBody(body: string | null | undefined): boolean {
  if (!body) return false;
  return body.split('\n').length > LONG_BODY_LINES || body.length > LONG_BODY_CHARS;
}
