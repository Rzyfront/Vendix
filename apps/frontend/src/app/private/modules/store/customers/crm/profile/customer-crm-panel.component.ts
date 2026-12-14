import {
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  EmptyStateComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
  SpinnerComponent,
  StoreUserSelectComponent,
  TextareaComponent,
  ToastService,
} from '../../../../../../shared/components';
import type { SelectorOption } from '../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { formatStoreDateTime } from '../../../../../../shared/utils/date.util';
import { CONSENT_KIND_LABELS, CONSENT_SOURCE_LABELS } from '../../../../../../shared/constants/marketing-consent.constants';
import { CrmService } from '../shared/crm.service';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CrmSegment } from '../shared/crm-segments.interface';
import {
  CrmConsent,
  CrmConsentEvent,
  CrmConsentKind,
  CrmCustomerSource,
  CrmNote,
  CrmOpportunity,
  CrmPerson,
  CrmPipeline,
  CrmStage,
  CrmTag,
  CrmTask,
  CrmTimelineItem,
  CrmTimelineType,
  CrmAdOrigin,
  CustomerCrmMemberships,
  CustomerCrmProfile,
  UpdateCustomerCrmProfile,
  personName,
} from '../shared/crm.interface';
import {
  CRM_CONSENT_LABELS,
  CRM_SOURCE_LABELS,
  CRM_TIMELINE_META,
  adLabel,
  safeAdUrl,
  crmCanSeeAll,
  formatDateTime,
  isTaskSupporter,
  supportLine,
  taskCompletedMessage,
  taskMoveLine,
  timelineStatusLabel,
} from '../shared/crm.utils';
import { CrmAutomaticBadgeComponent } from '../shared/crm-automatic-badge.component';
import { CrmTagsManagerModalComponent } from '../shared/crm-tags-manager-modal.component';
import { compareCrmTags } from '../shared/crm-tags.constants';
import { TaskCompleteModalComponent } from '../shared/task-complete-modal.component';
import { TaskFormModalComponent } from '../shared/task-form-modal.component';
import { OpportunityFormModalComponent } from '../pipeline/opportunity-form-modal.component';
import { CustomerSectionComponent, CustomerSectionEmptyComponent } from '../../components/customer-section/customer-section.component';
import { VendixAccountBlockComponent } from '../../../platform-crm/vendix-account-block.component';
import { canSeeVendixAccount } from '../../../platform-crm/platform-crm.interface';
import type { CrmEmailListItem } from '../inbox/crm-inbox.interface';
import {
  EMAIL_STATUS_TONE_CLASS,
  INBOX_ROUTE,
  customerSentEmailsLink,
  emailOriginLabel,
  emailStatusMeta,
  emailSubjectLabel,
  isFailedEmail,
} from '../inbox/crm-inbox.utils';

const TIMELINE_PAGE = 20;
/** Pending follow-ups listed in the profile; the rest live in Tareas. */
const FOLLOW_UPS_SHOWN = 5;
/** Latest emails listed in the profile; the rest live in «Correos enviados». */
const EMAILS_SHOWN = 5;
const CONSENT_CHANNELS = [
  { key: 'whatsapp', label: 'WhatsApp' },
  { key: 'sms', label: 'SMS' },
  { key: 'email', label: 'Correo' },
  { key: 'ai_ads', label: 'Publicidad inteligente' },
] as const;

/** Same chip for segments and tags, so the profile and the list match. */
const CHIP =
  'inline-flex h-8 max-w-full items-center gap-1 rounded-full border px-3 text-xs font-semibold';
const SEGMENT_CHIP = `${CHIP} border-primary/25 bg-primary/10 text-primary-on-tint`;
const TAG_CHIP = `${CHIP} border-border bg-surface text-text-secondary`;
/** Delivery state of an email in «Correos recibidos»; the tone adds border and text color. */
const EMAIL_STATUS_CHIP =
  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-semibold';

/**
 * Pestaña CRM de la ficha del cliente (PLAN-CRM §7, H2): relación comercial,
 * tablero (pipeline y etapa), seguimientos, correos recibidos (QUI-1198),
 * segmentos, etiquetas, RFM, notas y la línea de tiempo unificada. Todo se opera desde aquí con los mismos
 * endpoints que usan Pipeline, Tareas y Segmentos.
 */
@Component({
  selector: 'app-customer-crm-panel',
  standalone: true,
  imports: [
    FormsModule,
    RouterLink,
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    CurrencyPipe,
    EmptyStateComponent,
    IconComponent,
    InputComponent,
    SelectorComponent,
    SpinnerComponent,
    StoreUserSelectComponent,
    TextareaComponent,
    CrmAutomaticBadgeComponent,
    CrmTagsManagerModalComponent,
    TaskCompleteModalComponent,
    TaskFormModalComponent,
    OpportunityFormModalComponent,
    CustomerSectionComponent,
    CustomerSectionEmptyComponent,
    VendixAccountBlockComponent,
  ],
  template: `
    @if (loading() && !profile()) {
      <div class="flex justify-center py-12"><app-spinner></app-spinner></div>
    } @else if (error() && !profile()) {
      <app-card>
        <app-empty-state
          icon="alert-triangle"
          title="No pudimos cargar el CRM del cliente"
          [description]="error()!"
          [showActionButton]="false"
          [showRefreshButton]="true"
          (refreshClick)="reload()"
        ></app-empty-state>
      </app-card>
    } @else if (profile(); as p) {
      <div class="flex flex-col gap-4 md:gap-6">
        <!-- Relationship -->
        <app-customer-section title="Relación comercial" icon="user-check">
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <app-selector
              label="Etapa"
              placeholder="Sin etapa"
              [options]="stageOptions()"
              [disabled]="!canUpdate() || saving()"
              [ngModel]="p.stage?.id ?? ''"
              (ngModelChange)="patch({ stage_id: $event ? +$event : null })"
            ></app-selector>

            <app-selector
              label="Origen"
              placeholder="Sin origen"
              [options]="sourceOptions"
              [disabled]="!canUpdate() || saving()"
              [ngModel]="p.source ?? ''"
              (ngModelChange)="patch({ source: $event || null })"
            ></app-selector>

            @if (p.ad_origin; as ad) {
              <div class="flex flex-col gap-1 sm:col-span-2 lg:col-span-3">
                <span class="text-sm font-medium text-text-primary">Origen por anuncio</span>
                <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-text-secondary">
                  <span class="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary-on-tint">
                    <app-icon name="megaphone" [size]="12"></app-icon>
                    Llegó por el anuncio {{ adName(ad) }}
                  </span>
                  @if (ad.campaign_name) {
                    <span>Campaña: {{ ad.campaign_name }}</span>
                  }
                  @if (adDate(ad.at); as when) {
                    <span>· {{ when }}</span>
                  }
                  @if (adUrl(ad.source_url); as url) {
                    <a class="font-semibold text-primary hover:underline" [href]="url" target="_blank" rel="noopener noreferrer">Ver anuncio</a>
                  }
                </div>
              </div>
            }

            <div class="flex flex-col gap-1">
              <span class="text-sm font-medium text-text-primary">Responsable</span>
              @if (canAssign()) {
                <app-store-user-select
                  placeholder="Sin asignar"
                  lookupMode="staff"
                  [disabled]="saving()"
                  [value]="p.owner?.id ?? null"
                  [valueLabel]="ownerName() || null"
                  (valueChange)="onOwnerChange($event)"
                ></app-store-user-select>
              } @else {
                <span class="text-sm text-text-secondary">{{ ownerName() || 'Sin asignar' }}</span>
              }
            </div>
          </div>

          <dl class="mt-4 grid grid-cols-2 gap-3 border-t border-border pt-4 sm:grid-cols-3">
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

          <div class="mt-4 flex flex-col gap-2 border-t border-border pt-4">
            <span class="text-xs font-semibold text-text-secondary">Consentimientos</span>
            <div class="flex flex-wrap gap-2">
              @for (channel of consentChannels; track channel.key) {
                <select
                  class="h-8 rounded-xl border border-border bg-surface px-2 text-xs text-text-primary"
                  [attr.aria-label]="'Consentimiento ' + channel.label"
                  [disabled]="!canUpdate() || saving()"
                  [ngModel]="p.consents[channel.key]"
                  (ngModelChange)="setConsent(channel.key, $event)"
                >
                  @for (option of consentOptions; track option.value) {
                    <option [value]="option.value">{{ channel.label }}: {{ option.label }}</option>
                  }
                </select>
              }
            </div>
            @if (p.consents.source) {
              <span class="text-xs text-text-secondary" data-testid="consent-source">
                Último cambio: {{ consentSourceLabel(p.consents.source) }}
              </span>
            }
            <button
              type="button"
              class="self-start text-xs font-semibold text-primary hover:underline"
              data-testid="consent-history-toggle"
              [attr.aria-expanded]="historyOpen()"
              (click)="toggleHistory()"
            >
              {{ historyOpen() ? 'Ocultar historial de permisos' : 'Ver historial de permisos' }}
            </button>
            @if (historyOpen()) {
              <div class="flex flex-col gap-2" data-testid="consent-history">
                <span class="text-xs font-semibold text-text-secondary">Historial de permisos</span>
                @if (historyLoading()) {
                  <span class="text-xs text-text-secondary">Cargando…</span>
                } @else if (historyError()) {
                  <span class="text-xs text-error">{{ historyError() }}</span>
                } @else if (history().length === 0) {
                  <span class="text-xs text-text-secondary">Aún no hay cambios registrados.</span>
                } @else {
                  <ul class="flex flex-col gap-2">
                    @for (event of history(); track event.id) {
                      <li class="rounded-xl border border-border p-2 text-xs text-text-primary">
                        <span class="font-semibold">{{ consentKindLabel(event.consent) }}:</span>
                        {{ consentValueLabel(event.previous_value) }} → {{ consentValueLabel(event.new_value) }}
                        <span class="block text-text-secondary">
                          {{ consentSourceLabel(event.source) }} · {{ consentActor(event) }} · {{ dateTime(event.created_at) }}
                        </span>
                      </li>
                    }
                  </ul>
                }
              </div>
            }
          </div>
        </app-customer-section>

        <!-- Cuenta Vendix: solo en una tienda de la org plataforma y con el permiso de sistema; si no, el chunk ni se descarga. -->
        @if (canSeeVendixAccount()) {
          @defer {
            <app-vendix-account-block [customerId]="customerId()"></app-vendix-account-block>
          }
        }

        <div class="grid grid-cols-1 gap-4 md:gap-6 lg:grid-cols-2">
          <!-- Board -->
          @if (canReadPipeline()) {
            <app-customer-section title="Tablero" icon="trending-up" hint="Pipeline y etapa en que va el cliente.">
              <a
                slot="actions"
                routerLink="/admin/customers/pipeline"
                class="inline-flex h-8 items-center gap-1 rounded-xl border border-border px-3 text-xs font-semibold text-text-primary hover:bg-primary/5"
              >
                <app-icon name="external-link" [size]="14"></app-icon>
                Ver pipeline
              </a>

              @if (boardLoading() && !opportunities().length) {
                <div class="flex justify-center py-4"><app-spinner size="sm"></app-spinner></div>
              } @else {
                <ul class="flex flex-col gap-2" role="list">
                  @for (opportunity of opportunities(); track opportunity.id) {
                    <li class="flex flex-col gap-2 rounded-xl border border-border p-3 sm:flex-row sm:items-center sm:justify-between">
                      <div class="min-w-0">
                        <p class="truncate text-sm font-semibold text-text-primary">{{ opportunity.title }}</p>
                        <p class="text-xs text-text-secondary">
                          {{ pipelineName(opportunity.pipeline_id) }}
                          @if (opportunity.amount !== null) {
                            · {{ +opportunity.amount | currency }}
                          }
                        </p>
                      </div>
                      @if (canManagePipeline()) {
                        <select
                          class="h-8 rounded-xl border border-border bg-surface px-2 text-xs font-semibold text-text-primary"
                          [attr.aria-label]="'Etapa de ' + opportunity.title"
                          [disabled]="boardSaving()"
                          [ngModel]="opportunity.stage_id"
                          (ngModelChange)="moveOpportunity(opportunity, +$event)"
                        >
                          @for (stage of placeableStages(opportunity.pipeline_id, opportunity.stage_id); track stage.id) {
                            <option [ngValue]="stage.id">{{ stage.name }}</option>
                          }
                        </select>
                      } @else {
                        <app-badge variant="primary" size="xs">{{ opportunity.stage?.name }}</app-badge>
                      }
                    </li>
                  } @empty {
                    <app-customer-section-empty
                      icon="trending-up"
                      text="El cliente aún no está en ningún tablero."
                    ></app-customer-section-empty>
                  }
                </ul>
              }

              @if (canManagePipeline() && pipelines().length) {
                <div class="mt-4 flex border-t border-border pt-4">
                  <app-button variant="outline" size="md" (clicked)="openNewOpportunity()">
                    <app-icon slot="icon" name="plus" [size]="14"></app-icon>
                    Nueva oportunidad
                  </app-button>
                </div>
              }
            </app-customer-section>
          }

          <!-- Follow-ups -->
          @if (canManageTasks()) {
            <app-customer-section title="Seguimientos" icon="check-square" hint="Tareas pendientes con este cliente.">
              <app-button slot="actions" variant="outline" size="sm" (clicked)="taskModalOpen.set(true)">
                <app-icon slot="icon" name="plus" [size]="14"></app-icon>
                Nuevo seguimiento
              </app-button>

              @if (tasksLoading() && !tasks().length) {
                <div class="flex justify-center py-4"><app-spinner size="sm"></app-spinner></div>
              } @else {
                <ul class="flex flex-col gap-2" role="list">
                  @for (task of tasks(); track task.id) {
                    <li class="flex items-start gap-3 rounded-xl border border-border p-3">
                      <button
                        type="button"
                        class="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border text-primary hover:bg-primary/10"
                        [attr.aria-label]="'Completar ' + task.title"
                        [disabled]="completingId() === task.id"
                        (click)="completeTask(task)"
                      >
                        <app-icon name="check" [size]="14"></app-icon>
                      </button>
                      <div class="min-w-0 flex-1">
                        <p class="text-sm font-semibold text-text-primary">{{ task.title }}</p>
                        <p class="flex flex-wrap items-center gap-x-2 text-xs text-text-secondary">
                          @if (task.due_at) {
                            <span class="inline-flex items-center gap-1">
                              <app-icon name="calendar" [size]="12"></app-icon>
                              {{ dateTime(task.due_at) }}
                            </span>
                          }
                          <span>{{ name(task.assigned_user) || 'Sin responsable' }}</span>
                          @if (supportLine(task.support_users); as line) {
                            <span>· {{ line }}</span>
                          }
                          @if (isSupporter(task)) {
                            <app-badge variant="info" size="xs">Apoyo</app-badge>
                          }
                          @if (task.previous_task; as previous) {
                            <span class="inline-flex items-center gap-1">
                              <app-icon name="git-branch" [size]="12"></app-icon>
                              Viene de «{{ previous.title }}»
                            </span>
                          }
                          @if (task.is_overdue) {
                            <app-badge variant="error" size="xs">Vencida</app-badge>
                          }
                        </p>
                        @if (moveLine(task); as line) {
                          <p class="flex items-center gap-1 text-xs text-text-secondary">
                            <app-icon name="trending-up" [size]="12"></app-icon>
                            {{ line }}
                          </p>
                        }
                        @if (task.description) {
                          <p class="mt-1 whitespace-pre-line text-xs text-text-secondary">{{ task.description }}</p>
                        }
                      </div>
                    </li>
                  } @empty {
                    <app-customer-section-empty
                      icon="check-square"
                      text="Sin seguimientos pendientes."
                    ></app-customer-section-empty>
                  }
                </ul>
                @if (tasksTotal() > tasks().length) {
                  <a
                    routerLink="/admin/customers/tasks"
                    class="mt-3 inline-flex text-xs font-semibold text-primary hover:underline"
                  >
                    Ver los {{ tasksTotal() }} en Tareas
                  </a>
                }
              }
            </app-customer-section>
          }

          <!-- Emails the customer received (QUI-1198) -->
          @if (canReadInbox()) {
            <app-customer-section
              title="Correos recibidos"
              icon="mail"
              [hint]="emailsHint()"
            >
              @if (emailsLoading() && !emails().length) {
                <div class="flex justify-center py-4" role="status" aria-label="Cargando correos">
                  <app-spinner size="sm"></app-spinner>
                </div>
              } @else if (emailsError()) {
                <div
                  class="flex flex-col items-center gap-2 rounded-xl border border-dashed border-error/25 px-4 py-5 text-center"
                  role="alert"
                >
                  <p class="text-sm text-error">{{ emailsError() }}</p>
                  <app-button variant="outline" size="sm" (clicked)="loadEmails()">
                    <app-icon slot="icon" name="refresh-cw" [size]="14"></app-icon>
                    Reintentar
                  </app-button>
                </div>
              } @else if (!emails().length) {
                <app-customer-section-empty
                  icon="mail"
                  [text]="emailsEmptyText()"
                  data-testid="customer-emails-empty"
                ></app-customer-section-empty>
              } @else {
                <ul class="flex flex-col gap-2" role="list">
                  @for (email of emails(); track email.id) {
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
                          <span class="shrink-0 text-xs text-text-secondary">
                            {{ emailDate(email) }}
                          </span>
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
                @if (emailsTotal() > emailsShown) {
                  <a
                    [routerLink]="sentEmailsLink().path"
                    [queryParams]="sentEmailsLink().queryParams"
                    class="mt-3 inline-flex text-xs font-semibold text-primary hover:underline"
                  >
                    Ver todos ({{ emailsTotal() }}) en Correos enviados
                  </a>
                }
              }
            </app-customer-section>
          }

          <!-- Segments -->
          <app-customer-section title="Segmentos" icon="users" hint="Los segmentos por regla se actualizan solos.">
            <div class="flex flex-wrap gap-2">
              @for (segment of memberships()?.segments ?? []; track segment.id) {
                <span [class]="segmentChip" [attr.title]="segmentVia(segment.via)">
                  <app-icon [name]="segment.via === 'manual' ? 'users' : 'sparkles'" [size]="12"></app-icon>
                  <span class="truncate">{{ segment.name }}</span>
                  @if (canUpdate() && segment.via === 'manual') {
                    <button
                      type="button"
                      class="rounded-full p-0.5 hover:bg-primary/15"
                      [attr.aria-label]="'Quitar del segmento ' + segment.name"
                      [disabled]="segmentSaving()"
                      (click)="removeFromSegment(segment.id)"
                    >
                      <app-icon name="x" [size]="12"></app-icon>
                    </button>
                  }
                </span>
              } @empty {
                <app-customer-section-empty class="w-full" icon="users" text="No está en ningún segmento."></app-customer-section-empty>
              }
            </div>
            @if (canUpdate()) {
              <div class="mt-4 flex flex-col gap-2 border-t border-border pt-4 sm:flex-row sm:items-end">
                <app-selector
                  class="flex-1"
                  label="Agregar a un segmento"
                  placeholder="Elige un segmento"
                  [options]="availableSegmentOptions()"
                  [disabled]="segmentSaving() || !availableSegmentOptions().length"
                  [ngModel]="segmentPick() ?? ''"
                  (ngModelChange)="segmentPick.set($event ? +$event : null)"
                ></app-selector>
                <app-button
                  variant="outline"
                  size="md"
                  [disabled]="!segmentPick()"
                  [loading]="segmentSaving()"
                  (clicked)="addPickedSegment()"
                >
                  Agregar
                </app-button>
              </div>
              @if (canManageSegments()) {
                <div class="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end">
                  <app-input
                    class="flex-1"
                    label="Crear segmento"
                    placeholder="Nombre del segmento nuevo"
                    [maxlength]="120"
                    [ngModel]="newSegment()"
                    (ngModelChange)="newSegment.set($event)"
                    (keydown.enter)="createSegment()"
                  ></app-input>
                  <app-button
                    variant="outline"
                    size="md"
                    [disabled]="!newSegment().trim()"
                    [loading]="segmentSaving()"
                    (clicked)="createSegment()"
                  >
                    Crear y agregar
                  </app-button>
                </div>
              }
            }
          </app-customer-section>

          <!-- Tags -->
          <app-customer-section title="Etiquetas" icon="tag" hint="Marcas manuales para agrupar y filtrar.">
            @if (canManageSegments()) {
              <app-button slot="actions" variant="outline" size="sm" (clicked)="tagsManagerOpen.set(true)">
                <app-icon slot="icon" name="settings-2" [size]="14"></app-icon>
                Gestionar etiquetas
              </app-button>
            }
            <div class="flex flex-wrap gap-2">
              @for (tag of p.tags; track tag.id) {
                <span
                  [class]="tagChip"
                  [attr.title]="tag.description ? 'Cuándo se pone: ' + tag.description : null"
                >
                  <app-icon name="tag" [size]="12" [style.color]="tag.color"></app-icon>
                  <span class="truncate">{{ tag.name }}</span>
                  @if (canUpdate()) {
                    <button
                      type="button"
                      class="rounded-full p-0.5 hover:bg-primary/10"
                      [attr.aria-label]="'Quitar etiqueta ' + tag.name"
                      [disabled]="saving()"
                      (click)="removeTag(tag.id)"
                    >
                      <app-icon name="x" [size]="12"></app-icon>
                    </button>
                  }
                </span>
              } @empty {
                <app-customer-section-empty class="w-full" icon="tag" text="Sin etiquetas."></app-customer-section-empty>
              }
            </div>
            @if (canUpdate()) {
              <div class="mt-4 flex flex-col gap-2 border-t border-border pt-4 sm:flex-row sm:items-end">
                <app-selector
                  class="flex-1"
                  label="Agregar etiqueta"
                  placeholder="Elige una etiqueta"
                  [options]="availableTagOptions()"
                  [helpText]="tagPickHelp()"
                  [disabled]="saving() || !availableTagOptions().length"
                  [ngModel]="tagPick() ?? ''"
                  (ngModelChange)="tagPick.set($event ? +$event : null)"
                ></app-selector>
                <app-button
                  variant="outline"
                  size="md"
                  [disabled]="!tagPick()"
                  [loading]="saving()"
                  (clicked)="addPickedTag()"
                >
                  Agregar
                </app-button>
              </div>
              @if (canManageSegments()) {
                <div class="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end">
                  <app-input
                    class="flex-1"
                    label="Crear etiqueta"
                    placeholder="Nombre de la etiqueta nueva"
                    [maxlength]="60"
                    [ngModel]="newTag()"
                    (ngModelChange)="newTag.set($event)"
                    (keydown.enter)="createTag()"
                  ></app-input>
                  <app-button
                    variant="outline"
                    size="md"
                    [disabled]="!newTag().trim()"
                    [loading]="saving()"
                    (clicked)="createTag()"
                  >
                    Crear y agregar
                  </app-button>
                </div>
              }
            }
          </app-customer-section>

          <!-- RFM -->
          <app-customer-section title="Valor del cliente (RFM)" icon="award">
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
          </app-customer-section>

          <!-- Notes -->
          <app-customer-section title="Notas" icon="sticky-note">
            @if (canUpdate()) {
              <div class="flex flex-col gap-2">
                <app-textarea
                  placeholder="Escribe una nota sobre el cliente..."
                  [ngModel]="noteDraft()"
                  (ngModelChange)="noteDraft.set($event)"
                ></app-textarea>
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <label class="flex items-center gap-2 text-sm text-text-secondary">
                    <input type="checkbox" [ngModel]="notePinned()" (ngModelChange)="notePinned.set($event)" />
                    Fijar arriba
                  </label>
                  <app-button
                    variant="outline"
                    size="sm"
                    [disabled]="!noteDraft().trim()"
                    [loading]="savingNote()"
                    (clicked)="addNote()"
                  >
                    Guardar nota
                  </app-button>
                </div>
              </div>
            }
            <ul class="mt-4 flex flex-col gap-2" role="list">
              @for (note of notes(); track note.id) {
                <li [class]="note.is_pinned ? pinnedNote : plainNote">
                  <div class="mb-1 flex items-center justify-between gap-2 text-xs text-text-secondary">
                    <span class="inline-flex items-center gap-1">
                      @if (note.is_pinned) {
                        <app-icon name="pin" [size]="12"></app-icon>
                      }
                      {{ name(note.created_by) || 'Alguien del equipo' }} · {{ dateTime(note.created_at) }}
                    </span>
                    @if (canUpdate()) {
                      <button type="button" class="text-xs font-semibold text-primary hover:underline" (click)="togglePin(note)">
                        {{ note.is_pinned ? 'Desfijar' : 'Fijar' }}
                      </button>
                    }
                  </div>
                  <p class="whitespace-pre-line text-sm text-text-primary">{{ note.body }}</p>
                </li>
              } @empty {
                <app-customer-section-empty icon="sticky-note" text="Aún no hay notas."></app-customer-section-empty>
              }
            </ul>
          </app-customer-section>
        </div>

        <!-- Timeline -->
        <app-customer-section title="Línea de tiempo" icon="history">
          <div class="mb-4 flex flex-wrap gap-2" role="group" aria-label="Filtrar línea de tiempo">
            <button
              type="button"
              [class]="filterChip(!types().length)"
              [attr.aria-pressed]="!types().length"
              (click)="setTypes([])"
            >
              Todo
            </button>
            @for (type of timelineTypes; track type) {
              <button
                type="button"
                [class]="filterChip(types().includes(type))"
                [attr.aria-pressed]="types().includes(type)"
                (click)="toggleType(type)"
              >
                <app-icon [name]="meta(type).icon" [size]="12"></app-icon>
                {{ meta(type).label }}
              </button>
            }
          </div>

          @if (timelineError()) {
            <p class="text-sm text-error">{{ timelineError() }}</p>
          }
          <ol class="flex flex-col gap-3">
            @for (item of timeline(); track item.type + '-' + item.ref.id + '-' + item.at) {
              <li class="flex gap-3">
                <span
                  class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"
                  aria-hidden="true"
                >
                  <app-icon [name]="meta(item.type).icon" [size]="14"></app-icon>
                </span>
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-baseline justify-between gap-2">
                    <span class="text-sm font-semibold text-text-primary">
                      @if (item.type === 'message') {
                        <a class="hover:underline" routerLink="/admin/customers/inbox" [queryParams]="{ c: item.ref.id }">{{ item.title }}</a>
                      } @else {
                        {{ item.title }}
                      }
                    </span>
                    <span class="text-xs text-text-secondary">{{ dateTime(item.at) }}</span>
                  </div>
                  <div class="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-text-secondary">
                    @if (timelineStatus(item); as label) {
                      <app-badge variant="neutral" size="xs">{{ label }}</app-badge>
                    }
                    @if (item.amount !== null) {
                      <span class="font-bold">{{ +item.amount | currency }}</span>
                    }
                    @if (item.actor) {
                      <span>· {{ name(item.actor) }}</span>
                    }
                    @if (item.due_at) {
                      <span>· Vence {{ storeDateTime(item.due_at) }}</span>
                    }
                  </div>
                  @if (item.summary) {
                    <p class="mt-1 whitespace-pre-line text-sm text-text-secondary">{{ item.summary }}</p>
                  }
                </div>
              </li>
            } @empty {
              @if (!timelineLoading()) {
                <app-customer-section-empty icon="history" text="Sin actividad todavía."></app-customer-section-empty>
              }
            }
          </ol>
          @if (timelineLoading()) {
            <div class="flex justify-center py-4"><app-spinner size="sm"></app-spinner></div>
          } @else if (nextBefore()) {
            <div class="mt-4 flex justify-center">
              <app-button variant="outline" size="sm" (clicked)="loadTimeline(false)">Cargar más</app-button>
            </div>
          }
        </app-customer-section>
      </div>

      <app-crm-task-form-modal
        [isOpen]="taskModalOpen()"
        (isOpenChange)="taskModalOpen.set($event)"
        [fixedCustomer]="p.customer"
        (saved)="onTaskSaved()"
      ></app-crm-task-form-modal>

      <app-crm-task-complete-modal></app-crm-task-complete-modal>

      @if (canManagePipeline()) {
        <app-crm-opportunity-form-modal
          [isOpen]="opportunityModalOpen()"
          (isOpenChange)="opportunityModalOpen.set($event)"
          [presetCustomer]="formCustomer()"
          [lockCustomer]="true"
          [pipelines]="pipelines()"
          [presetPipelineId]="defaultPipelineId()"
          (saved)="onOpportunitySaved()"
        ></app-crm-opportunity-form-modal>
      }

      @if (canManageSegments()) {
        <app-crm-tags-manager-modal
          [isOpen]="tagsManagerOpen()"
          (isOpenChange)="onTagsManagerOpenChange($event)"
          (changed)="onTagsChanged($event)"
        ></app-crm-tags-manager-modal>
      }
    }
  `,
})
export class CustomerCrmPanelComponent {
  private readonly crm = inject(CrmService);
  private readonly segmentsApi = inject(CrmSegmentsService);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);
  private readonly settings = inject(StoreSettingsFacade);

  readonly customerId = input.required<number>();

  protected readonly profile = signal<CustomerCrmProfile | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly saving = signal(false);
  protected readonly pipelines = signal<CrmPipeline[]>([]);
  /** Every active stage, so the profile stage can be set (or cleared) without an opportunity. */
  protected readonly stageOptions = computed<SelectorOption[]>(() =>
    this.pipelines().flatMap((pipeline) =>
      pipeline.stages
        .filter((stage) => stage.is_active !== false)
        .map((stage) => ({
          value: stage.id,
          label:
            this.pipelines().length > 1 ? `${pipeline.name} · ${stage.name}` : stage.name,
        })),
    ),
  );
  protected readonly tagCatalog = signal<CrmTag[]>([]);
  protected readonly tagPick = signal<number | null>(null);
  protected readonly newTag = signal('');
  protected readonly tagsManagerOpen = signal(false);
  /** The catalog changed while the manager was open: refresh on close. */
  private tagsDirty = false;
  protected readonly notes = signal<CrmNote[]>([]);
  protected readonly noteDraft = signal('');
  protected readonly notePinned = signal(false);
  protected readonly savingNote = signal(false);
  protected readonly timeline = signal<CrmTimelineItem[]>([]);
  protected readonly timelineLoading = signal(false);
  protected readonly timelineError = signal<string | null>(null);
  protected readonly nextBefore = signal<string | null>(null);
  protected readonly types = signal<CrmTimelineType[]>([]);
  protected readonly taskModalOpen = signal(false);

  // Board
  protected readonly opportunities = signal<CrmOpportunity[]>([]);
  protected readonly boardLoading = signal(false);
  protected readonly boardSaving = signal(false);
  /** "Nueva oportunidad": the pipeline's form, with this customer fixed. */
  protected readonly opportunityModalOpen = signal(false);

  // Follow-ups
  protected readonly tasks = signal<CrmTask[]>([]);
  protected readonly tasksTotal = signal(0);
  protected readonly tasksLoading = signal(false);
  protected readonly completingId = signal<number | null>(null);
  /** Asks whether to move the customer's opportunity when completing. */
  private readonly completer = viewChild(TaskCompleteModalComponent);

  // Emails the customer received
  protected readonly emails = signal<CrmEmailListItem[]>([]);
  protected readonly emailsTotal = signal(0);
  /** «Ver todos» only when the profile does not already list them all (r6 H12). */
  protected readonly emailsShown = EMAILS_SHOWN;
  protected readonly emailsLoading = signal(false);
  protected readonly emailsError = signal<string | null>(null);
  protected readonly inboxRoute = INBOX_ROUTE;
  protected readonly sentEmailsLink = computed(() => customerSentEmailsLink(this.customerId()));
  /** Latest request wins: a load of the previous customer never touches this one (r4 H4). */
  private emailsSeq = 0;

  // Segments
  protected readonly memberships = signal<CustomerCrmMemberships | null>(null);
  protected readonly segmentCatalog = signal<CrmSegment[]>([]);
  protected readonly segmentPick = signal<number | null>(null);
  protected readonly newSegment = signal('');
  protected readonly segmentSaving = signal(false);

  protected readonly segmentChip = SEGMENT_CHIP;
  protected readonly plainNote = 'rounded-xl border border-border p-3';
  protected readonly pinnedNote = 'rounded-xl border border-primary/25 bg-primary/5 p-3';
  protected readonly tagChip = TAG_CHIP;
  protected readonly consentChannels = CONSENT_CHANNELS;
  protected readonly historyOpen = signal(false);
  protected readonly historyLoading = signal(false);
  protected readonly historyError = signal<string | null>(null);
  protected readonly history = signal<CrmConsentEvent[]>([]);
  protected readonly timelineTypes = Object.keys(CRM_TIMELINE_META) as CrmTimelineType[];
  protected adName(ad: CrmAdOrigin): string {
    return adLabel(ad);
  }

  protected adDate(iso: string | null): string {
    return formatDateTime(iso);
  }

  protected readonly sourceOptions: SelectorOption[] = (
    Object.keys(CRM_SOURCE_LABELS) as CrmCustomerSource[]
  ).map((value) => ({ value, label: CRM_SOURCE_LABELS[value] }));
  protected readonly consentOptions = (Object.keys(CRM_CONSENT_LABELS) as CrmConsent[]).map(
    (value) => ({ value, label: CRM_CONSENT_LABELS[value] }),
  );

  protected readonly canUpdate = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:customers:update'),
  );
  protected readonly canAssign = computed(() => crmCanSeeAll(this.auth));
  /**
   * r9 H8: without `store:crm_inbox:assign` the profile keeps the inbox rule
   * (D77): only emails of conversations assigned to the viewer. The section
   * says so, instead of an empty history that reads as «nothing was sent».
   */
  protected readonly emailsHint = computed(() =>
    this.canAssign()
      ? 'Lo último que la tienda le envió por correo.'
      : 'Solo ves los correos de conversaciones asignadas a ti.',
  );
  protected readonly emailsEmptyText = computed(() =>
    this.canAssign()
      ? 'Aún no le has enviado correos.'
      : 'No hay correos en conversaciones asignadas a ti. Quien administra la Bandeja ve el historial completo.',
  );
  protected readonly canManageSegments = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_segments:manage'),
  );
  protected readonly canManageTasks = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_tasks:manage'),
  );
  protected readonly canReadPipeline = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_pipeline:read'),
  );
  /** Same permission as the Bandeja API (`store:crm_inbox:read`). */
  protected readonly canReadInbox = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_inbox:read'),
  );
  /** Sin atajo por owner: `platform:crm_link:read` es de sistema (solo Vendix Platform). */
  protected readonly canSeeVendixAccount = computed(() => canSeeVendixAccount(this.auth));
  protected readonly canManagePipeline = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_pipeline:manage'),
  );

  protected readonly ownerName = computed(() => personName(this.profile()?.owner));
  /** The customer the form opens with, fixed; never copied into the title. */
  protected readonly formCustomer = computed<CrmPerson>(
    () => this.profile()?.customer ?? { id: this.customerId(), first_name: null, last_name: null },
  );
  /** Where a new opportunity starts; the user can change it in the form. */
  protected readonly defaultPipelineId = computed(() => {
    const pipelines = this.pipelines();
    return (pipelines.find((row) => row.is_default) ?? pipelines[0])?.id ?? null;
  });
  protected readonly availableTagOptions = computed<SelectorOption[]>(() => {
    const assigned = new Set((this.profile()?.tags ?? []).map((tag) => tag.id));
    // <select> no tiene encabezados: el grupo va delante del nombre y las
    // opciones salen agrupadas en el orden de la hoja, con «Sin grupo» al final.
    return this.tagCatalog()
      .filter((tag) => !assigned.has(tag.id))
      .sort(compareCrmTags)
      .map((tag) => ({
        value: tag.id,
        label: tag.group_name ? `${tag.group_name} · ${tag.name}` : tag.name,
      }));
  });
  /** The tag chosen in the selector, to show its «cuándo se pone» below it. */
  protected readonly pickedTag = computed(() => {
    const id = this.tagPick();
    return id === null ? null : (this.tagCatalog().find((tag) => tag.id === id) ?? null);
  });
  protected readonly tagPickHelp = computed(() => {
    const description = this.pickedTag()?.description;
    return description ? `Cuándo se pone: ${description}` : '';
  });
  /** Segments the customer is not in yet; adding to a rule segment pins them by hand too. */
  protected readonly availableSegmentOptions = computed<SelectorOption[]>(() => {
    const current = new Set((this.memberships()?.segments ?? []).map((segment) => segment.id));
    return this.segmentCatalog()
      .filter((segment) => !current.has(segment.id))
      .map((segment) => ({
        value: segment.id,
        label: segment.is_dynamic ? segment.name : `${segment.name} (manual)`,
      }));
  });
  protected readonly rfmVariant = computed(() => {
    const segment = this.profile()?.rfm.segment ?? '';
    if (['Campeones', 'Leales'].includes(segment)) return 'success' as const;
    if (['En riesgo', 'No podemos perderlos', 'Perdidos'].includes(segment)) {
      return 'error' as const;
    }
    if (segment === 'Necesitan atención' || segment === 'Hibernando') return 'warning' as const;
    return 'info' as const;
  });

  constructor() {
    effect(() => {
      const id = this.customerId();
      untracked(() => {
        this.profile.set(null);
        this.timeline.set([]);
        this.opportunities.set([]);
        this.tasks.set([]);
        this.emails.set([]);
        this.emailsTotal.set(0);
        this.memberships.set(null);
        this.reload();
      });
      void id;
    });
  }

  protected readonly name = personName;
  protected readonly dateTime = formatDateTime;
  protected readonly adUrl = safeAdUrl;
  protected readonly timelineStatus = timelineStatusLabel;
  /** Store time zone (QUI-1221: due date of a task in the activity). */
  protected readonly storeDateTime = (value: string) =>
    formatStoreDateTime(value, this.settings.timezone());
  protected readonly moveLine = taskMoveLine;
  protected readonly supportLine = supportLine;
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
  /** "Apoyo" badge: the viewer helps with the task without owning it. */
  protected readonly isSupporter = (task: CrmTask) =>
    isTaskSupporter(task, this.auth.userId());
  protected meta(type: CrmTimelineType) {
    return CRM_TIMELINE_META[type];
  }

  protected filterChip(active: boolean): string {
    return `${CHIP} ${
      active
        ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
        : 'border-border text-text-secondary hover:bg-primary/5'
    }`;
  }

  protected segmentVia(via: CustomerCrmMemberships['segments'][number]['via']): string {
    if (via === 'manual') return 'Agregado a mano';
    if (via === 'rule') return 'Cumple las reglas del segmento';
    return 'Cumple las reglas y fue agregado a mano';
  }

  protected pipelineName(pipelineId: number): string {
    return this.pipelines().find((pipeline) => pipeline.id === pipelineId)?.name ?? 'Pipeline';
  }

  /**
   * Stages an opportunity can be moved to from here: active, not lost (losing
   * asks for a reason, which the Pipeline screen collects). The current stage
   * stays listed so the selector shows it.
   */
  protected placeableStages(pipelineId: number, currentStageId?: number): CrmStage[] {
    const pipeline = this.pipelines().find((row) => row.id === pipelineId);
    return (pipeline?.stages ?? []).filter(
      (stage) =>
        stage.id === currentStageId || (stage.is_active !== false && stage.kind !== 'lost'),
    );
  }

  async reload(): Promise<void> {
    const id = this.customerId();
    this.loading.set(true);
    this.error.set(null);
    try {
      const [profile, notes] = await Promise.all([
        firstValueFrom(this.crm.profile(id)),
        firstValueFrom(this.crm.notes(id)),
      ]);
      this.profile.set(profile);
      this.notes.set(notes);
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
    // Catalogs and side blocks are best effort: the panel works without them.
    firstValueFrom(this.crm.tags())
      .then((rows) => this.tagCatalog.set(rows))
      .catch(() => undefined);
    firstValueFrom(this.segmentsApi.segments())
      .then((rows) => this.segmentCatalog.set(rows))
      .catch(() => undefined);
    void this.loadMemberships();
    void this.loadTasks();
    void this.loadEmails();
    void this.loadBoard();
    void this.loadTimeline(true);
  }

  private refreshProfile(): void {
    firstValueFrom(this.crm.profile(this.customerId()))
      .then((profile) => this.profile.set(profile))
      .catch(() => undefined);
  }

  // ── Board ───────────────────────────────────────────────
  private async loadBoard(): Promise<void> {
    if (!this.canReadPipeline()) return;
    this.boardLoading.set(true);
    try {
      if (!this.pipelines().length) {
        this.pipelines.set(await firstValueFrom(this.crm.pipelines()));
      }
      const customerId = this.customerId();
      const boards = await Promise.all(
        this.pipelines().map((pipeline) =>
          firstValueFrom(this.crm.board({ pipeline_id: pipeline.id, customer_id: customerId })),
        ),
      );
      if (customerId !== this.customerId()) return;
      this.opportunities.set(
        boards
          .flatMap((board) => board.stages.flatMap((stage) => stage.opportunities))
          .filter((opportunity) => opportunity.status !== 'lost'),
      );
    } catch {
      this.opportunities.set([]);
    } finally {
      this.boardLoading.set(false);
    }
  }

  /**
   * Nothing is created here: the form opens with the customer fixed and the
   * user types the title and the rest before saving.
   */
  openNewOpportunity(): void {
    if (!this.canManagePipeline() || !this.pipelines().length) return;
    this.opportunityModalOpen.set(true);
  }

  /** The form already showed its toast; refresh what the new card changes. */
  onOpportunitySaved(): void {
    this.afterBoardChange();
  }

  /** Same request the Pipeline screen sends when a card is dragged. */
  async moveOpportunity(opportunity: CrmOpportunity, stageId: number): Promise<void> {
    if (!stageId || stageId === opportunity.stage_id || this.boardSaving()) return;
    this.boardSaving.set(true);
    try {
      await firstValueFrom(this.crm.moveOpportunity(opportunity.id, { stage_id: stageId }));
      this.toast.success('Etapa actualizada');
      this.afterBoardChange();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      void this.loadBoard();
    } finally {
      this.boardSaving.set(false);
    }
  }

  private afterBoardChange(): void {
    void this.loadBoard();
    this.refreshProfile();
    void this.loadMemberships();
    void this.loadTimeline(true);
  }

  // ── Emails received ─────────────────────────────────────
  async loadEmails(): Promise<void> {
    if (!this.canReadInbox()) return;
    const customerId = this.customerId();
    const seq = ++this.emailsSeq;
    this.emailsLoading.set(true);
    this.emailsError.set(null);
    try {
      const page = await firstValueFrom(this.crm.customerEmails(customerId, EMAILS_SHOWN));
      if (seq !== this.emailsSeq) return;
      this.emails.set(page.data);
      this.emailsTotal.set(page.total);
    } catch (error) {
      if (seq !== this.emailsSeq) return;
      this.emails.set([]);
      this.emailsTotal.set(0);
      this.emailsError.set(parseApiError(error).userMessage);
    } finally {
      // Only the latest request ends the loading state (r4 H4).
      if (seq === this.emailsSeq) this.emailsLoading.set(false);
    }
  }

  // ── Follow-ups ──────────────────────────────────────────
  private async loadTasks(): Promise<void> {
    if (!this.canManageTasks()) return;
    const customerId = this.customerId();
    this.tasksLoading.set(true);
    try {
      const page = await firstValueFrom(
        this.crm.tasks({
          customer_id: customerId,
          status: 'pending',
          assigned: crmCanSeeAll(this.auth) ? 'all' : 'me',
          limit: FOLLOW_UPS_SHOWN,
        }),
      );
      if (customerId !== this.customerId()) return;
      this.tasks.set(page.data);
      this.tasksTotal.set(page.total);
    } catch {
      this.tasks.set([]);
      this.tasksTotal.set(0);
    } finally {
      this.tasksLoading.set(false);
    }
  }

  async completeTask(task: CrmTask): Promise<void> {
    if (this.completingId()) return;
    this.completingId.set(task.id);
    try {
      const completer = this.completer();
      const completed = completer
        ? await completer.complete(task)
        : await firstValueFrom(this.crm.completeTask(task.id));
      // Dismissed: nothing changed.
      if (!completed) return;
      this.toast.success(taskCompletedMessage(completed, 'Seguimiento completado'));
      // The task may have moved one of the opportunities listed above.
      if (completed.opportunity_move?.moved) void this.loadBoard();
      void this.loadTasks();
      this.refreshProfile();
      void this.loadTimeline(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.completingId.set(null);
    }
  }

  onTaskSaved(): void {
    this.refreshProfile();
    void this.loadTasks();
    void this.loadTimeline(true);
  }

  // ── Segments ────────────────────────────────────────────
  private async loadMemberships(): Promise<void> {
    const customerId = this.customerId();
    try {
      const row = await firstValueFrom(this.crm.customerSegments(customerId));
      if (customerId === this.customerId()) this.memberships.set(row);
    } catch {
      // The block keeps its last state; the rest of the panel still works.
    }
  }

  addPickedSegment(): Promise<void> {
    const segmentId = this.segmentPick();
    return segmentId ? this.addToSegment(segmentId) : Promise.resolve();
  }

  private async addToSegment(segmentId: number): Promise<void> {
    if (this.segmentSaving()) return;
    this.segmentSaving.set(true);
    try {
      this.memberships.set(
        await firstValueFrom(this.crm.addToSegment(this.customerId(), segmentId)),
      );
      this.segmentPick.set(null);
      this.toast.success('Cliente agregado al segmento');
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.segmentSaving.set(false);
    }
  }

  async removeFromSegment(segmentId: number): Promise<void> {
    if (this.segmentSaving()) return;
    this.segmentSaving.set(true);
    try {
      this.memberships.set(
        await firstValueFrom(this.crm.removeFromSegment(this.customerId(), segmentId)),
      );
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.segmentSaving.set(false);
    }
  }

  /** A segment created here is manual: it holds the customers added by hand. */
  async createSegment(): Promise<void> {
    const name = this.newSegment().trim();
    if (!name || this.segmentSaving()) return;
    this.segmentSaving.set(true);
    let created: CrmSegment;
    try {
      created = await firstValueFrom(this.segmentsApi.createSegment({ name, is_dynamic: false }));
      this.segmentCatalog.update((rows) => [...rows, created]);
      this.newSegment.set('');
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return;
    } finally {
      this.segmentSaving.set(false);
    }
    await this.addToSegment(created.id);
  }

  // ── Profile ─────────────────────────────────────────────
  setTypes(types: CrmTimelineType[]): void {
    this.types.set(types);
    void this.loadTimeline(true);
  }

  toggleType(type: CrmTimelineType): void {
    const current = this.types();
    this.setTypes(
      current.includes(type) ? current.filter((t) => t !== type) : [...current, type],
    );
  }

  protected consentKindLabel(kind: string): string {
    return CONSENT_KIND_LABELS[kind] ?? kind;
  }

  protected consentSourceLabel(source: string): string {
    return CONSENT_SOURCE_LABELS[source] ?? source;
  }

  protected consentValueLabel(value: CrmConsent | null): string {
    return value ? CRM_CONSENT_LABELS[value] : 'Sin registro';
  }

  protected consentActor(event: CrmConsentEvent): string {
    return event.actor ? personName(event.actor) || 'Alguien del equipo' : 'El cliente';
  }

  toggleHistory(): void {
    const open = !this.historyOpen();
    this.historyOpen.set(open);
    if (open) void this.loadHistory();
  }

  async loadHistory(): Promise<void> {
    this.historyLoading.set(true);
    this.historyError.set(null);
    try {
      this.history.set(await firstValueFrom(this.crm.consentHistory(this.customerId())));
    } catch (error) {
      this.history.set([]);
      this.historyError.set(parseApiError(error).userMessage);
    } finally {
      this.historyLoading.set(false);
    }
  }

  setConsent(channel: CrmConsentKind, value: CrmConsent): void {
    void this.patch({ consents: { [channel]: value } }).then(() => {
      if (this.historyOpen()) void this.loadHistory();
    });
  }

  onOwnerChange(ownerId: number | null): void {
    if (ownerId === (this.profile()?.owner?.id ?? null)) return;
    void this.patch({ owner_user_id: ownerId });
  }

  async patch(body: UpdateCustomerCrmProfile): Promise<void> {
    if (this.saving()) return;
    this.saving.set(true);
    try {
      this.profile.set(await firstValueFrom(this.crm.updateProfile(this.customerId(), body)));
      this.toast.success('Cliente actualizado');
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      // Re-read so the controls show the stored value again.
      this.refreshProfile();
    } finally {
      this.saving.set(false);
    }
  }

  addPickedTag(): Promise<void> {
    const tagId = this.tagPick();
    return tagId ? this.addTag(tagId) : Promise.resolve();
  }

  addTag(tagId: number): Promise<void> {
    const ids = (this.profile()?.tags ?? []).map((tag) => tag.id);
    return this.saveTags([...ids, tagId]);
  }

  removeTag(tagId: number): Promise<void> {
    const ids = (this.profile()?.tags ?? []).map((tag) => tag.id);
    return this.saveTags(ids.filter((id) => id !== tagId));
  }

  async createTag(): Promise<void> {
    const name = this.newTag().trim();
    if (!name || this.saving()) return;
    this.saving.set(true);
    let created: CrmTag;
    try {
      created = await firstValueFrom(this.crm.createTag({ name }));
      this.tagCatalog.update((rows) => [...rows, created]);
      this.newTag.set('');
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return;
    } finally {
      this.saving.set(false);
    }
    await this.addTag(created.id);
  }

  onTagsManagerOpenChange(open: boolean): void {
    this.tagsManagerOpen.set(open);
    if (open || !this.tagsDirty) return;
    this.tagsDirty = false;
    // Server truth after the local reconcile: a deleted tag can also change
    // which rule segments the customer matches.
    this.refreshProfile();
    void this.loadMemberships();
  }

  /**
   * The tag manager changed the catalog: renamed or recolored tags update in
   * place and deleted ones leave the customer, without reloading the panel.
   */
  onTagsChanged(catalog: CrmTag[]): void {
    this.tagsDirty = true;
    this.tagCatalog.set(catalog);
    const byId = new Map(catalog.map((tag) => [tag.id, tag]));
    this.profile.update((profile) =>
      profile
        ? {
            ...profile,
            tags: profile.tags.flatMap((tag) => {
              const current = byId.get(tag.id);
              return current
                ? [
                    {
                      ...tag,
                      name: current.name,
                      color: current.color,
                      group_name: current.group_name,
                      description: current.description,
                    },
                  ]
                : [];
            }),
          }
        : profile,
    );
    const picked = this.tagPick();
    if (picked !== null && !byId.has(picked)) this.tagPick.set(null);
  }

  private async saveTags(tagIds: number[]): Promise<void> {
    if (this.saving()) return;
    this.saving.set(true);
    try {
      const tags = await firstValueFrom(this.crm.setTags(this.customerId(), tagIds));
      this.profile.update((profile) => (profile ? { ...profile, tags } : profile));
      this.tagPick.set(null);
      // A tag can make the customer match a rule segment.
      void this.loadMemberships();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }

  /** Latest request wins: a reset (new filter, new note) supersedes a load in flight. */
  private timelineRequest = 0;

  async loadTimeline(reset: boolean): Promise<void> {
    if (!reset && this.timelineLoading()) return;
    const request = ++this.timelineRequest;
    this.timelineLoading.set(true);
    this.timelineError.set(null);
    try {
      const page = await firstValueFrom(
        this.crm.timeline(this.customerId(), {
          types: this.types(),
          before: reset ? null : this.nextBefore(),
          limit: TIMELINE_PAGE,
        }),
      );
      if (request !== this.timelineRequest) return;
      this.timeline.update((rows) => (reset ? page.data : [...rows, ...page.data]));
      this.nextBefore.set(page.meta.has_more ? page.meta.next_before : null);
    } catch (error) {
      if (request === this.timelineRequest) {
        this.timelineError.set(parseApiError(error).userMessage);
      }
    } finally {
      if (request === this.timelineRequest) this.timelineLoading.set(false);
    }
  }

  async addNote(): Promise<void> {
    const body = this.noteDraft().trim();
    if (!body || this.savingNote()) return;
    this.savingNote.set(true);
    try {
      await firstValueFrom(
        this.crm.createNote(this.customerId(), { body, is_pinned: this.notePinned() }),
      );
      this.noteDraft.set('');
      this.notePinned.set(false);
      this.notes.set(await firstValueFrom(this.crm.notes(this.customerId())));
      void this.loadTimeline(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.savingNote.set(false);
    }
  }

  async togglePin(note: CrmNote): Promise<void> {
    try {
      await firstValueFrom(
        this.crm.updateNote(this.customerId(), note.id, { is_pinned: !note.is_pinned }),
      );
      this.notes.set(await firstValueFrom(this.crm.notes(this.customerId())));
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }
}
