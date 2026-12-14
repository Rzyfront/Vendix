import { Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  ButtonComponent,
  IconComponent,
  SpinnerComponent,
} from '../../../../../../../shared/components';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { formatStoreDateTime } from '../../../../../../../shared/utils/date.util';
import { CrmAutomaticBadgeComponent } from '../../../crm/shared/crm-automatic-badge.component';
import type { CrmEmailListItem } from '../../../crm/inbox/crm-inbox.interface';
import {
  EMAIL_STATUS_TONE_CLASS,
  INBOX_ROUTE,
  customerSentEmailsLink,
  emailOriginLabel,
  emailStatusMeta,
  emailSubjectLabel,
  isFailedEmail,
} from '../../../crm/inbox/crm-inbox.utils';
import { CustomerSectionEmptyComponent } from '../../../components/customer-section/customer-section.component';
import { CustomerProfileSideGroupComponent } from '../sidebar/profile-side-group.component';
import { VendixAccountBlockComponent } from '../../../../platform-crm/vendix-account-block.component';
import { CustomerProfileStore, EMAILS_SHOWN } from '../customer-profile.store';

/** Delivery state of an email in «Correos enviados»; the tone adds border and text color. */
const EMAIL_STATUS_CHIP =
  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-semibold';

/**
 * Secondary groups of the profile side panel (QUI-1250): sent emails (folded
 * by default) and the Vendix account. State lives in the shared CustomerProfileStore.
 */
@Component({
  selector: 'app-customer-profile-summary',
  standalone: true,
  imports: [
    RouterLink,
    ButtonComponent,
    IconComponent,
    SpinnerComponent,
    CrmAutomaticBadgeComponent,
    CustomerProfileSideGroupComponent,
    CustomerSectionEmptyComponent,
    VendixAccountBlockComponent,
  ],
  template: `
    <div class="flex flex-col">
      @if (store.canReadInbox()) {
        <app-customer-profile-side-group
          title="Correos enviados"
          icon="mail"
          [expanded]="false"
          data-testid="summary-emails"
        >
          @if (emailsHint(); as hint) {
            <p class="mb-2 text-xs text-text-secondary">{{ hint }}</p>
          }
          @if (store.emailsLoading() && !store.emails().length) {
            <div class="flex justify-center py-4" role="status" aria-label="Cargando correos">
              <app-spinner size="sm"></app-spinner>
            </div>
          } @else if (store.emailsError()) {
            <div
              class="flex flex-col items-center gap-2 rounded-xl border border-dashed border-error/25 px-4 py-5 text-center"
              role="alert"
            >
              <p class="text-sm text-error">{{ store.emailsError() }}</p>
              <app-button variant="outline" size="sm" (clicked)="store.loadEmails()">
                <app-icon slot="icon" name="refresh-cw" [size]="14"></app-icon>
                Reintentar
              </app-button>
            </div>
          } @else if (!store.emails().length) {
            <app-customer-section-empty
              icon="mail"
              [text]="emailsEmptyText()"
              data-testid="customer-emails-empty"
            ></app-customer-section-empty>
          } @else {
            <ul class="flex flex-col gap-2" role="list">
              @for (email of store.emails(); track email.id) {
                <li>
                  <a
                    [routerLink]="inboxRoute"
                    [queryParams]="{ c: email.conversation_id, m: email.id }"
                    class="block rounded-xl border border-border p-3 hover:bg-primary/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                    [attr.aria-label]="'Abrir el correo en la Bandeja: ' + subject(email.subject)"
                  >
                    <div class="flex items-start justify-between gap-2">
                      <p class="min-w-0 truncate text-sm font-semibold text-text-primary">
                        {{ subject(email.subject) }}
                      </p>
                      <span class="shrink-0 text-xs text-text-secondary">{{ emailDate(email) }}</span>
                    </div>
                    <div class="mt-1 flex flex-wrap items-center gap-2 text-xs text-text-secondary">
                      <span [class]="statusChip(email)">
                        <app-icon [name]="status(email).icon" [size]="12"></app-icon>
                        {{ status(email).label }}
                      </span>
                      @if (email.is_automatic) {
                        <app-crm-automatic-badge></app-crm-automatic-badge>
                      }
                      @if (origin(email); as label) {
                        <span>{{ label }}</span>
                      }
                      @if (email.attachments_count > 0) {
                        <span class="inline-flex items-center gap-1">
                          <app-icon name="paperclip" [size]="12"></app-icon>
                          <span class="sr-only">Adjuntos:</span>{{ email.attachments_count }}
                        </span>
                      }
                    </div>
                    @if (failed(email) && email.status_reason) {
                      <p class="mt-1 flex items-start gap-1 text-xs text-error">
                        <app-icon name="alert-triangle" [size]="12" class="mt-0.5 shrink-0"></app-icon>
                        {{ email.status_reason }}
                      </p>
                    }
                  </a>
                </li>
              }
            </ul>
            @if (store.emailsTotal() > emailsShown) {
              <a
                [routerLink]="sentEmailsLink().path"
                [queryParams]="sentEmailsLink().queryParams"
                class="mt-3 inline-flex text-xs font-semibold text-primary hover:underline"
              >
                Ver todos ({{ store.emailsTotal() }}) en Correos enviados
              </a>
            }
          }
        </app-customer-profile-side-group>
      }

      <!-- Cuenta Vendix: solo en una tienda de la org plataforma y con el permiso de sistema; si no, el chunk ni se descarga. -->
      @if (store.canSeeVendixAccount()) {
        @defer {
          <app-vendix-account-block [customerId]="store.customerId()!"></app-vendix-account-block>
        }
      }
    </div>
  `,
})
export class CustomerProfileSummaryComponent {
  protected readonly store = inject(CustomerProfileStore);
  /**
   * Kept for the page binding. «Correos enviados» is secondary and starts
   * folded on every viewport, so no group currently depends on it.
   */
  readonly collapsedByDefault = input(false);
  private readonly settings = inject(StoreSettingsFacade);

  /** «Ver todos» only when the profile does not already list them all (r6 H12). */
  protected readonly emailsShown = EMAILS_SHOWN;
  protected readonly inboxRoute = INBOX_ROUTE;
  protected readonly sentEmailsLink = computed(() =>
    customerSentEmailsLink(this.store.customerId() ?? 0),
  );
  /**
   * r9 H8: without `store:crm_inbox:assign` the profile keeps the inbox rule
   * (D77): only emails of conversations assigned to the viewer.
   */
  protected readonly emailsHint = computed(() =>
    this.store.canAssign()
      ? 'Lo último que la tienda le envió por correo.'
      : 'Solo ves los correos de conversaciones asignadas a ti.',
  );
  protected readonly emailsEmptyText = computed(() =>
    this.store.canAssign()
      ? 'Aún no le has enviado correos.'
      : 'No hay correos en conversaciones asignadas a ti. Quien administra la Bandeja ve el historial completo.',
  );
  protected readonly subject = emailSubjectLabel;
  protected readonly failed = (email: CrmEmailListItem) => isFailedEmail(email.status);
  protected readonly status = (email: CrmEmailListItem) => emailStatusMeta(email.status);
  /** Store time zone, like the detail and «Correos enviados» (r4 H8). */
  protected readonly emailDate = (email: CrmEmailListItem) =>
    formatStoreDateTime(email.sent_at ?? email.created_at, this.settings.timezone());
  protected readonly statusChip = (email: CrmEmailListItem) =>
    `${EMAIL_STATUS_CHIP} ${EMAIL_STATUS_TONE_CLASS[emailStatusMeta(email.status).tone]}`;
  protected readonly origin = (email: CrmEmailListItem) =>
    emailOriginLabel(email.origin, email.origin_name);
}
