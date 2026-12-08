import {
  Component,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  ConfirmationModalComponent,
  EmptyStateComponent,
  IconComponent,
  ModalComponent,
  ToastService,
} from '../../../../../../../shared/components';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { formatStoreDateTime } from '../../../../../../../shared/utils/date.util';
import { CrmEmailsService } from '../crm-emails.service';
import {
  CrmEmailDetail,
  CrmEmailDetailAttachment,
  CrmEmailResendResult,
} from '../crm-inbox.interface';
import {
  EMAIL_ORIGIN_META,
  EMAIL_STATUS_TONE_CLASS,
  RESEND_BLOCK_TEXT,
  emailEventLabel,
  emailOriginLabel,
  emailStatusMeta,
  emailTemplateLabel,
  followDownloadUrl,
  formatBytes,
  isFailedEmail,
  personName,
} from '../crm-inbox.utils';
import { EmailPreviewFrameComponent } from './email-preview-frame.component';

/**
 * Detail of one sent email (QUI-1198): who it went to, when, origin,
 * template, delivery state with its history, the preview as the customer
 * received it, attachments by temporary link and «Reenviar». Full screen on
 * mobile.
 */
@Component({
  selector: 'app-crm-email-detail-modal',
  standalone: true,
  imports: [
    ButtonComponent,
    ConfirmationModalComponent,
    EmptyStateComponent,
    IconComponent,
    ModalComponent,
    EmailPreviewFrameComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="detail()?.subject || 'Correo enviado'"
      [subtitle]="detail() ? 'Así lo recibió tu cliente.' : ''"
      size="xl"
      [fullScreenOnMobile]="true"
    >
      @if (error()) {
        <app-empty-state
          icon="triangle-alert"
          iconColor="error"
          title="No pudimos abrir el correo"
          [description]="error() ?? ''"
          [showActionButton]="false"
          [showRefreshButton]="true"
          (refreshClick)="reload()"
        ></app-empty-state>
      } @else if (messageId() === null) {
        <app-empty-state
          icon="mail"
          title="No hay un correo seleccionado"
          description="Elige un correo de la lista para ver su detalle."
          [showActionButton]="false"
          [showRefreshButton]="false"
        ></app-empty-state>
      } @else if (loading() || !detail()) {
        <div class="flex flex-col gap-3" role="status" aria-label="Cargando correo">
          @for (row of skeletonRows; track row) {
            <div class="h-4 animate-pulse rounded-full bg-[var(--color-surface-muted)]"></div>
          }
          <div class="h-64 animate-pulse rounded-xl bg-[var(--color-surface-muted)]"></div>
        </div>
      } @else {
        @let d = detail()!;
        <div class="flex flex-col gap-4">
          <!-- Summary -->
          <dl class="grid grid-cols-1 gap-x-4 gap-y-2 text-sm sm:grid-cols-2">
            <div class="min-w-0">
              <dt class="text-xs font-semibold text-[var(--color-text-secondary)]">Para</dt>
              <dd class="break-all text-[var(--color-text-primary)]">
                {{ recipient() }}
              </dd>
            </div>
            <div>
              <dt class="text-xs font-semibold text-[var(--color-text-secondary)]">
                Fecha y hora
              </dt>
              <dd class="text-[var(--color-text-primary)]">{{ date(d.sent_at || d.created_at) }}</dd>
            </div>
            <div class="min-w-0">
              <dt class="text-xs font-semibold text-[var(--color-text-secondary)]">Origen</dt>
              <dd class="flex flex-wrap items-center gap-1.5 text-[var(--color-text-primary)]">
                @if (d.is_automatic) {
                  <span
                    class="inline-flex items-center gap-1 rounded-full border border-[var(--color-border)] px-2 py-0.5 text-xs font-semibold text-[var(--color-text-secondary)]"
                  >
                    <app-icon name="bot" [size]="12"></app-icon>
                    Automático
                  </span>
                }
                <span class="inline-flex min-w-0 items-center gap-1">
                  <app-icon [name]="originIcon()" [size]="14" class="shrink-0"></app-icon>
                  <span class="break-words">{{ originLabel() || 'Sin origen' }}</span>
                </span>
              </dd>
            </div>
            <div class="min-w-0">
              <dt class="text-xs font-semibold text-[var(--color-text-secondary)]">Plantilla</dt>
              <dd class="break-words text-[var(--color-text-primary)]">
                {{ templateLabel() || 'Sin plantilla' }}
              </dd>
            </div>
            @if (d.sent_by) {
              <div class="min-w-0">
                <dt class="text-xs font-semibold text-[var(--color-text-secondary)]">
                  Enviado por
                </dt>
                <dd class="text-[var(--color-text-primary)]">{{ sender() }}</dd>
              </div>
            }
            @if (d.resent_from) {
              <div>
                <dt class="text-xs font-semibold text-[var(--color-text-secondary)]">
                  Reenvío de
                </dt>
                <dd class="text-[var(--color-text-primary)]">
                  Correo del {{ date(d.resent_from.created_at) }}
                </dd>
              </div>
            }
            <div class="sm:col-span-2">
              <dt class="text-xs font-semibold text-[var(--color-text-secondary)]">Estado</dt>
              <dd class="mt-1 flex flex-wrap items-center gap-2">
                <span
                  class="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-semibold"
                  [class]="statusClass()"
                >
                  <app-icon [name]="status().icon" [size]="12"></app-icon>
                  {{ status().label }}
                </span>
                @if (failed() && d.status_reason) {
                  <span class="text-xs text-error">{{ d.status_reason }}</span>
                }
              </dd>
            </div>
          </dl>

          <!-- Delivery history -->
          @if (d.events.length > 0) {
            <section aria-labelledby="email-history-title">
              <h3
                id="email-history-title"
                class="mb-2 inline-flex items-center gap-1 text-xs font-semibold uppercase tracking-wide text-[var(--color-text-secondary)]"
              >
                <app-icon name="history" [size]="12"></app-icon>
                Historial de entrega
              </h3>
              <ol class="flex flex-col gap-1.5 border-l border-[var(--color-border)] pl-3">
                @for (event of d.events; track event.id) {
                  <li class="text-sm">
                    <span class="font-semibold text-[var(--color-text-primary)]">
                      {{ eventLabel(event.event_type) }}
                    </span>
                    <span class="text-xs text-[var(--color-text-secondary)]">
                      · {{ date(event.occurred_at) }}
                    </span>
                    @if (event.reason_text) {
                      <p class="text-xs text-[var(--color-text-secondary)]">
                        {{ event.reason_text }}
                      </p>
                    }
                  </li>
                }
              </ol>
            </section>
          }

          <!-- Attachments -->
          @if (files().length > 0) {
            <section aria-labelledby="email-files-title">
              <h3
                id="email-files-title"
                class="mb-2 inline-flex items-center gap-1 text-xs font-semibold uppercase tracking-wide text-[var(--color-text-secondary)]"
              >
                <app-icon name="paperclip" [size]="12"></app-icon>
                Adjuntos
              </h3>
              <ul class="flex flex-col gap-2">
                @for (file of files(); track file.id) {
                  <li
                    class="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--color-border)] px-3 py-2"
                  >
                    <app-icon name="file-text" [size]="16" class="shrink-0"></app-icon>
                    <span class="min-w-0 flex-1">
                      <span class="block truncate text-sm font-semibold text-[var(--color-text-primary)]">
                        {{ file.filename }}
                      </span>
                      <span class="text-xs text-[var(--color-text-secondary)]">
                        {{ file.available ? size(file) : 'No disponible' }}
                      </span>
                    </span>
                    <app-button
                      variant="outline"
                      size="sm"
                      [disabled]="!file.available"
                      [loading]="downloading() === file.id"
                      (clicked)="download(file)"
                    >
                      <app-icon name="download" [size]="14" slot="icon"></app-icon>
                      Descargar
                    </app-button>
                  </li>
                }
              </ul>
            </section>
          }

          <!-- Preview -->
          <section aria-labelledby="email-preview-title">
            <h3
              id="email-preview-title"
              class="mb-2 inline-flex items-center gap-1 text-xs font-semibold uppercase tracking-wide text-[var(--color-text-secondary)]"
            >
              <app-icon name="eye" [size]="12"></app-icon>
              Vista previa
            </h3>
            @if (d.content_protected) {
              <div
                class="flex items-start gap-2 rounded-xl border border-[var(--color-border)] bg-background p-4 text-sm text-[var(--color-text-secondary)]"
              >
                <app-icon name="lock" [size]="16" class="mt-0.5 shrink-0"></app-icon>
                <p>
                  <span class="font-semibold text-[var(--color-text-primary)]">Contenido protegido.</span>
                  Este correo lleva códigos o enlaces de acceso privados, así que solo guardamos el
                  registro del envío.
                </p>
              </div>
            } @else if (d.preview_available) {
              <app-crm-email-preview-frame
                [messageId]="d.id"
                [frameTitle]="'Vista previa: ' + (d.subject || 'correo sin asunto')"
              ></app-crm-email-preview-frame>
            } @else {
              <div
                class="flex items-start gap-2 rounded-xl border border-[var(--color-border)] bg-background p-4 text-sm text-[var(--color-text-secondary)]"
              >
                <app-icon name="circle-alert" [size]="16" class="mt-0.5 shrink-0"></app-icon>
                <p>El contenido de este correo no quedó guardado, así que no hay vista previa.</p>
              </div>
            }
          </section>

          @if (resendBlockedText()) {
            <p class="flex items-start gap-1 text-xs text-[var(--color-text-secondary)]">
              <app-icon name="circle-alert" [size]="12" class="mt-0.5 shrink-0"></app-icon>
              <span>{{ resendBlockedText() }}</span>
            </p>
          }
        </div>
      }

      <div slot="footer" class="flex flex-wrap justify-end gap-3">
        @if (showConversationLink() && detail(); as d) {
          <app-button
            variant="outline"
            size="md"
            (clicked)="openConversation.emit(d.conversation_id)"
          >
            <app-icon name="message-circle" [size]="16" slot="icon"></app-icon>
            Ver conversación
          </app-button>
        }
        @if (canResend() && detail()?.can_resend) {
          <app-button
            variant="primary"
            size="md"
            [loading]="resending()"
            (clicked)="confirmOpen.set(true)"
          >
            <app-icon name="repeat" [size]="16" slot="icon"></app-icon>
            Reenviar
          </app-button>
        }
      </div>
    </app-modal>

    <app-confirmation-modal
      [isOpen]="confirmOpen()"
      (isOpenChange)="confirmOpen.set($event)"
      title="Reenviar correo"
      [message]="confirmMessage()"
      confirmText="Reenviar"
      cancelText="Cancelar"
      (confirm)="resend()"
      (cancel)="confirmOpen.set(false)"
    ></app-confirmation-modal>
  `,
})
export class EmailDetailModalComponent {
  private readonly emails = inject(CrmEmailsService);
  private readonly toast = inject(ToastService);
  private readonly settings = inject(StoreSettingsFacade);

  readonly isOpen = model(false);
  readonly messageId = input<number | null>(null);
  /** `store:crm_inbox:manage`: the server checks it again. */
  readonly canResend = input(false);
  /** The flat list offers a jump to the conversation; the thread does not. */
  readonly showConversationLink = input(false);

  readonly resent = output<CrmEmailResendResult>();
  readonly openConversation = output<number>();

  protected readonly detail = signal<CrmEmailDetail | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly downloading = signal<number | null>(null);
  protected readonly resending = signal(false);
  protected readonly confirmOpen = signal(false);
  protected readonly skeletonRows = [1, 2, 3];
  private seq = 0;

  protected readonly status = computed(() =>
    emailStatusMeta(this.detail()?.status ?? 'queued'),
  );
  protected readonly statusClass = computed(
    () => EMAIL_STATUS_TONE_CLASS[this.status().tone],
  );
  protected readonly failed = computed(() =>
    isFailedEmail(this.detail()?.status ?? 'queued'),
  );
  protected readonly originLabel = computed(() => {
    const d = this.detail();
    return d ? emailOriginLabel(d.origin, d.origin_name) : '';
  });
  /** Same name as the card, never a technical key (r4 H5); the field already says «Plantilla». */
  protected readonly templateLabel = computed(() => {
    const d = this.detail();
    return d ? emailTemplateLabel(d.template_key, d.notice_label).replace(/^Plantilla: /, '') : '';
  });
  protected readonly originIcon = computed(() => {
    const origin = this.detail()?.origin;
    return origin ? EMAIL_ORIGIN_META[origin]?.icon ?? 'mail' : 'mail';
  });
  protected readonly recipient = computed(() => {
    const d = this.detail();
    if (!d) return '';
    const name = personName(d.conversation.customer);
    return name ? `${name} <${d.to_address}>` : d.to_address;
  });
  protected readonly sender = computed(
    () => personName(this.detail()?.sent_by) || 'Equipo',
  );
  /** Inline images live inside the preview. */
  protected readonly files = computed(() =>
    (this.detail()?.attachments ?? []).filter((file) => !file.inline),
  );
  protected readonly resendBlockedText = computed(() => {
    const d = this.detail();
    if (!d || !this.canResend() || d.can_resend || !d.resend_blocked_reason) return '';
    // Protected emails already explain themselves in the preview section.
    if (d.resend_blocked_reason === 'protected') return '';
    return RESEND_BLOCK_TEXT[d.resend_blocked_reason] ?? '';
  });
  protected readonly confirmMessage = computed(
    () =>
      `Se enviará de nuevo este correo a ${this.detail()?.to_address ?? 'tu cliente'}, con el mismo asunto, contenido y adjuntos.`,
  );

  constructor() {
    effect(() => {
      const open = this.isOpen();
      const id = this.messageId();
      untracked(() => {
        if (open && id !== null) {
          void this.load(id);
        } else if (open) {
          // Nothing to open: drop any stale load so the empty state shows (r5 H20).
          this.seq++;
          this.loading.set(false);
          this.error.set(null);
          this.detail.set(null);
        } else {
          this.seq++;
          this.confirmOpen.set(false);
        }
      });
    });
  }

  protected reload(): void {
    const id = this.messageId();
    if (id !== null) void this.load(id);
  }

  private async load(id: number): Promise<void> {
    const seq = ++this.seq;
    this.loading.set(true);
    this.error.set(null);
    this.detail.set(null);
    try {
      const detail = await firstValueFrom(this.emails.detail(id));
      if (seq !== this.seq) return;
      this.detail.set(detail);
    } catch (error) {
      if (seq !== this.seq) return;
      this.error.set(parseApiError(error).userMessage);
    } finally {
      if (seq === this.seq) this.loading.set(false);
    }
  }

  protected date(iso: string): string {
    return formatStoreDateTime(iso, this.settings.timezone());
  }

  protected eventLabel(type: string): string {
    return emailEventLabel(type);
  }

  protected size(file: CrmEmailDetailAttachment): string {
    return formatBytes(file.size_bytes);
  }

  protected async download(file: CrmEmailDetailAttachment): Promise<void> {
    const d = this.detail();
    if (!d || this.downloading() !== null) return;
    this.downloading.set(file.id);
    try {
      const signed = await firstValueFrom(this.emails.attachmentUrl(d.id, file.id));
      followDownloadUrl(signed.url);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.downloading.set(null);
    }
  }

  protected async resend(): Promise<void> {
    const d = this.detail();
    this.confirmOpen.set(false);
    if (!d || this.resending()) return;
    this.resending.set(true);
    try {
      const result = await firstValueFrom(this.emails.resend(d.id));
      this.toast.success(`Correo reenviado a ${result.to_address}`);
      this.resent.emit(result);
      this.isOpen.set(false);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.resending.set(false);
    }
  }
}
