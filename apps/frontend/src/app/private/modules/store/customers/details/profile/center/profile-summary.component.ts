import { Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  BadgeComponent,
  ButtonComponent,
  IconComponent,
  SpinnerComponent,
} from '../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { formatStoreDateTime } from '../../../../../../../shared/utils/date.util';
import { CRM_SHORT_DATE_TIME } from '../../../crm/shared/crm.utils';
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
 * Right column of the profile center (QUI-1219 S4): CRM summary, RFM, emails
 * received and the Vendix account. State lives in the shared CustomerProfileStore.
 */
@Component({
  selector: 'app-customer-profile-summary',
  standalone: true,
  imports: [
    RouterLink,
    BadgeComponent,
    ButtonComponent,
    CurrencyPipe,
    IconComponent,
    SpinnerComponent,
    CrmAutomaticBadgeComponent,
    CustomerProfileSideGroupComponent,
    CustomerSectionEmptyComponent,
    VendixAccountBlockComponent,
  ],
  template: `
    <div class="flex flex-col gap-3 md:gap-4">
      @if (store.profile(); as p) {
        <app-customer-profile-side-group
          title="Resumen CRM"
          icon="trending-up"
          [expanded]="!collapsedByDefault()"
          data-testid="summary-crm"
        >
          <dl class="grid grid-cols-1 gap-3">
            <div class="flex flex-col gap-1">
              <dt class="text-xs font-semibold text-text-secondary">Tareas abiertas</dt>
              <dd class="text-sm font-bold text-text-primary">
                {{ p.open_tasks }}
                @if (p.overdue_tasks) {
                  <span class="ml-1 text-xs font-semibold text-error">
                    · {{ p.overdue_tasks }} vencida{{ p.overdue_tasks === 1 ? '' : 's' }}
                  </span>
                }
              </dd>
            </div>
            <div class="flex flex-col gap-1">
              <dt class="text-xs font-semibold text-text-secondary">Oportunidades abiertas</dt>
              <dd class="text-sm font-bold text-text-primary">
                {{ p.open_opportunities.count }} · {{ +p.open_opportunities.amount | currency }}
              </dd>
            </div>
            <div class="flex flex-col gap-1">
              <dt class="text-xs font-semibold text-text-secondary">Último contacto</dt>
              <dd class="text-sm font-bold text-text-primary">
                {{ p.last_contact_at ? dateTime(p.last_contact_at) : '—' }}
              </dd>
            </div>
          </dl>
        </app-customer-profile-side-group>

        <app-customer-profile-side-group
          title="Valor del cliente (RFM)"
          icon="award"
          [expanded]="!collapsedByDefault()"
        >
          @if (p.rfm.segment) {
            <div class="flex flex-col gap-3">
              <div class="flex flex-wrap items-center gap-2">
                <app-badge [variant]="rfmVariant()" size="md">{{ p.rfm.segment }}</app-badge>
                @if (p.rfm.scores; as s) {
                  <span class="text-xs text-text-secondary">R {{ s.r }} · F {{ s.f }} · M {{ s.m }} (de 5)</span>
                }
              </div>
              <p class="text-sm text-text-secondary">{{ p.rfm.description }}</p>
              <div class="grid grid-cols-3 gap-2 text-center">
                <div class="rounded-xl bg-background p-2">
                  <div class="text-xs font-semibold text-text-secondary">Última compra</div>
                  <div class="text-sm font-bold text-text-primary">hace {{ p.rfm.recency_days }} d</div>
                </div>
                <div class="rounded-xl bg-background p-2">
                  <div class="text-xs font-semibold text-text-secondary">Compras</div>
                  <div class="text-sm font-bold text-text-primary">{{ p.rfm.frequency }}</div>
                </div>
                <div class="rounded-xl bg-background p-2">
                  <div class="text-xs font-semibold text-text-secondary">Gastado</div>
                  <div class="text-sm font-bold text-text-primary">{{ +p.rfm.monetary | currency }}</div>
                </div>
              </div>
              <p class="text-xs text-text-secondary">
                Comparado con los clientes que compraron en los últimos {{ p.rfm.period_days }} días.
              </p>
            </div>
          } @else {
            <app-customer-section-empty
              icon="award"
              [text]="'Sin compras finalizadas en los últimos ' + p.rfm.period_days + ' días: aún no hay segmento.'"
            ></app-customer-section-empty>
          }
        </app-customer-profile-side-group>
      }

      @if (store.canReadInbox()) {
        <app-customer-profile-side-group
          title="Correos enviados"
          icon="mail"
          [expanded]="!collapsedByDefault()"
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
   * On a phone the summary groups start folded, like the data column, so the
   * timeline stays close to the actions (r5 H7).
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
  protected readonly rfmVariant = computed(() => {
    const segment = this.store.profile()?.rfm.segment ?? '';
    if (['Campeones', 'Leales'].includes(segment)) return 'success' as const;
    if (['En riesgo', 'No podemos perderlos', 'Perdidos'].includes(segment)) {
      return 'error' as const;
    }
    if (segment === 'Necesitan atención' || segment === 'Hibernando') return 'warning' as const;
    return 'info' as const;
  });

  /** Store time zone, like the rest of the profile (r5 H6). */
  protected readonly dateTime = (value: string) =>
    formatStoreDateTime(value, this.settings.timezone(), CRM_SHORT_DATE_TIME);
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
