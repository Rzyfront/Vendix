import {
  Component,
  DestroyRef,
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
import { RouterLink } from '@angular/router';
import {
  BadgeComponent,
  DropdownComponent,
  EmptyStateComponent,
  IconComponent,
  ToastService,
} from '../../../../../../../shared/components';
import { CrmAdRef, CrmConversation, CrmMessage } from '../crm-inbox.interface';
import { adLabel, formatColombiaDateTime, safeAdUrl } from '../../shared/crm.utils';
import {
  CHANNEL_META,
  CONVERSATION_STATUS_META,
  MESSAGE_STATUS_META,
  contactLabel,
  conversationTitle,
  groupByDay,
  initials,
  personName,
  systemNotice,
  timeLabel,
} from '../crm-inbox.utils';
import { MessageComposerComponent } from './message-composer.component';
import { EmailMessageCardComponent } from './email-message-card.component';
import { MessageCampaignComponent } from './message-campaign.component';
import { MessageMediaComponent } from './message-media.component';
import { MediaViewerComponent } from './media-viewer.component';
import { MediaView, isStickerOnly } from './message-media.utils';
import { AgentStatusChipComponent } from './agent-status-chip.component';
import { AgentPendingActionsComponent } from './agent-pending-actions.component';
import { ConversationCustomerComponent } from './conversation-customer.component';
import { ChatOrderModalComponent } from '../chat-order/chat-order-modal.component';
import {
  MAX_ORDER_MESSAGES,
  canChooseForOrder,
  isInternalNote,
} from '../chat-order/chat-order-messages.utils';

/** How long a finger rests on a message to start selecting. */
const LONG_PRESS_MS = 450;
/** A finger that moves this much is scrolling. */
const LONG_PRESS_SLOP = 10;

export type ThreadAction =
  | 'assign'
  | 'close'
  | 'reopen'
  | 'read'
  | 'agent-pause'
  | 'agent-resume';

/** Right pane of the inbox: header, message history and reply box. */
@Component({
  selector: 'app-crm-conversation-thread',
  standalone: true,
  imports: [
    RouterLink,
    BadgeComponent,
    DropdownComponent,
    EmptyStateComponent,
    IconComponent,
    MessageComposerComponent,
    EmailMessageCardComponent,
    MessageCampaignComponent,
    MessageMediaComponent,
    MediaViewerComponent,
    AgentStatusChipComponent,
    AgentPendingActionsComponent,
    ConversationCustomerComponent,
    ChatOrderModalComponent,
  ],
  template: `
    @let c = conversation();
    <div class="flex h-full min-h-0 flex-col">
      <!-- Header (QUI-1251): lays out by the width of its pane, see styles. -->
      <header
        class="crm-thread-head relative z-10 border-b border-[var(--color-border)] px-3 py-2 lg:py-3"
        [class.crm-thread-head--condensed]="condensed()"
        data-testid="thread-header"
      >
        <div class="crm-thread-head__bar flex flex-wrap items-center gap-y-1">
          <button
            type="button"
            class="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-primary/10 lg:hidden"
            aria-label="Volver a la lista"
            (click)="back.emit()"
          >
            <app-icon name="arrow-left" [size]="18"></app-icon>
          </button>
          <div
            class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary"
            aria-hidden="true"
          >
            {{ avatar() }}
          </div>
          <div class="crm-thread-head__info min-w-0 flex-1">
            <div class="crm-thread-head__line flex-wrap items-center gap-2">
              <div class="crm-thread-head__name flex min-w-0" data-testid="thread-name">
                @if (c.customer) {
                  <a
                    class="truncate text-sm font-bold text-[var(--color-text-primary)] hover:text-primary hover:underline"
                    [routerLink]="['/admin/customers', c.customer.id]"
                    [attr.title]="title()"
                    >{{ title() }}</a
                  >
                } @else {
                  <h2
                    class="truncate text-sm font-bold text-[var(--color-text-primary)]"
                    [attr.title]="title()"
                  >
                    {{ title() }}
                  </h2>
                }
              </div>
              <div
                class="crm-thread-head__chips flex-wrap items-center gap-2"
                data-testid="thread-status"
              >
                <app-badge [variant]="statusMeta().variant" size="xsm">
                  {{ statusMeta().label }}
                </app-badge>
                @if (showAgent()) {
                  <app-crm-agent-status-chip [state]="c.agent_state"></app-crm-agent-status-chip>
                  @if (repliesLabel(); as replies) {
                    <span
                      class="text-xs text-[var(--color-text-secondary)]"
                      data-testid="agent-replies"
                    >
                      {{ replies }}
                    </span>
                  }
                }
              </div>
            </div>
            <div
              class="crm-thread-head__meta flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--color-text-secondary)]"
              data-testid="thread-meta"
            >
              <span class="inline-flex items-center gap-1">
                <app-icon [name]="channel().icon" [size]="12"></app-icon>
                {{ channel().label }} · {{ contact() }}
              </span>
              <span class="inline-flex items-center gap-1">
                <app-icon name="user" [size]="12"></app-icon>
                {{ assignee() || 'Sin asignar' }}
              </span>
              @if (c.ad; as ad) {
                @if (adUrl(ad.source_url); as url) {
                  <a
                    class="inline-flex min-w-0 max-w-full items-center gap-1 font-semibold text-primary hover:underline"
                    [href]="url"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <app-icon name="megaphone" [size]="12"></app-icon>
                    <span class="truncate">Llegó por el anuncio {{ adName(ad) }}</span>
                  </a>
                } @else {
                  <span class="inline-flex min-w-0 max-w-full items-center gap-1 font-semibold text-primary">
                    <app-icon name="megaphone" [size]="12"></app-icon>
                    <span class="truncate">Llegó por el anuncio {{ adName(ad) }}</span>
                  </span>
                }
              }
              @if (c.channel === 'whatsapp') {
                <span
                  class="inline-flex items-center gap-1"
                  [class.text-warning]="!c.window_open"
                >
                  <app-icon name="clock" [size]="12"></app-icon>
                  {{ windowLabel() }}
                </span>
              }
            </div>
          </div>
          @if (hasActions()) {
            <!-- Narrow pane: the actions fold into a «⋯» menu so the name keeps its row. -->
            <app-dropdown
              #menu
              align="right"
              class="crm-thread-head__menu shrink-0"
              data-testid="thread-actions-menu"
            >
              <span dropdown-trigger class="inline-flex items-center">
                <app-icon
                  [name]="busy() !== null ? 'loader-2' : 'more-horizontal'"
                  [spin]="busy() !== null"
                  [size]="16"
                  aria-hidden="true"
                ></app-icon>
                <span class="sr-only">Acciones de la conversación</span>
              </span>
              @if (c.unread_count > 0) {
                <button
                  dropdown-item
                  type="button"
                  role="menuitem"
                  [class]="menuItem"
                  [disabled]="busy() !== null"
                  (click)="runFromMenu('read', menu)"
                >
                  <app-icon name="check-check" [size]="16"></app-icon>
                  Marcar como leído
                </button>
              }
              @if (canPauseAgent()) {
                <button
                  dropdown-item
                  type="button"
                  role="menuitem"
                  [class]="menuItem"
                  [disabled]="busy() !== null"
                  (click)="runFromMenu('agent-pause', menu)"
                >
                  <app-icon name="pause" [size]="16"></app-icon>
                  Pausar IA
                </button>
              }
              @if (canResumeAgent()) {
                <button
                  dropdown-item
                  type="button"
                  role="menuitem"
                  [class]="menuItem"
                  [disabled]="busy() !== null"
                  (click)="runFromMenu('agent-resume', menu)"
                >
                  <app-icon name="play" [size]="16"></app-icon>
                  Retomar IA
                </button>
              }
              @if (canAssign()) {
                <button
                  dropdown-item
                  type="button"
                  role="menuitem"
                  [class]="menuItem"
                  [disabled]="busy() !== null"
                  (click)="runFromMenu('assign', menu)"
                >
                  <app-icon name="user-plus" [size]="16"></app-icon>
                  Asignar
                </button>
              }
              @if (canReopen()) {
                <button
                  dropdown-item
                  type="button"
                  role="menuitem"
                  [class]="menuItem"
                  [disabled]="busy() !== null"
                  (click)="runFromMenu('reopen', menu)"
                >
                  <app-icon name="rotate-ccw" [size]="16"></app-icon>
                  Reabrir
                </button>
              }
              @if (canClose()) {
                <button
                  dropdown-item
                  type="button"
                  role="menuitem"
                  [class]="menuItem"
                  [disabled]="busy() !== null"
                  (click)="runFromMenu('close', menu)"
                >
                  <app-icon name="circle-check" [size]="16"></app-icon>
                  Cerrar
                </button>
              }
            </app-dropdown>

            <!-- Wide pane: the labelled buttons of the desktop. -->
            <div
              class="crm-thread-head__actions shrink-0 items-center gap-1"
              data-testid="thread-actions"
            >
              @if (c.unread_count > 0) {
                <button
                  type="button"
                  class="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--color-border)] px-3 text-xs font-semibold text-[var(--color-text-primary)] hover:bg-primary/5 disabled:opacity-50"
                  [disabled]="busy() !== null"
                  (click)="action.emit('read')"
                >
                  <app-icon name="check-check" [size]="12"></app-icon>
                  <span>Marcar como leído</span>
                </button>
              }
              @if (canPauseAgent()) {
                <button
                  type="button"
                  class="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--color-border)] px-3 text-xs font-semibold text-[var(--color-text-primary)] hover:bg-primary/5 disabled:opacity-50"
                  data-testid="agent-pause"
                  aria-label="Pausar IA"
                  [disabled]="busy() !== null"
                  (click)="action.emit('agent-pause')"
                >
                  <app-icon
                    [name]="busy() === 'agent-pause' ? 'loader-2' : 'pause'"
                    [spin]="busy() === 'agent-pause'"
                    [size]="12"
                  ></app-icon>
                  <span>Pausar IA</span>
                </button>
              }
              @if (canResumeAgent()) {
                <button
                  type="button"
                  class="inline-flex h-8 items-center gap-1 rounded-full border border-primary/25 bg-primary/10 px-3 text-xs font-semibold text-primary-on-tint hover:bg-primary/15 disabled:opacity-50"
                  data-testid="agent-resume"
                  aria-label="Retomar IA"
                  [disabled]="busy() !== null"
                  (click)="action.emit('agent-resume')"
                >
                  <app-icon
                    [name]="busy() === 'agent-resume' ? 'loader-2' : 'play'"
                    [spin]="busy() === 'agent-resume'"
                    [size]="12"
                  ></app-icon>
                  <span>Retomar IA</span>
                </button>
              }
              @if (canAssign()) {
                <button
                  type="button"
                  class="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--color-border)] px-3 text-xs font-semibold text-[var(--color-text-primary)] hover:bg-primary/5 disabled:opacity-50"
                  [disabled]="busy() !== null"
                  (click)="action.emit('assign')"
                >
                  <app-icon name="user-plus" [size]="12"></app-icon>
                  <span>Asignar</span>
                </button>
              }
              @if (canReopen()) {
                <button
                  type="button"
                  class="inline-flex h-8 items-center gap-1 rounded-full border border-primary/25 bg-primary/10 px-3 text-xs font-semibold text-primary-on-tint hover:bg-primary/15 disabled:opacity-50"
                  [disabled]="busy() !== null"
                  (click)="action.emit('reopen')"
                >
                  <app-icon
                    [name]="busy() === 'reopen' ? 'loader-2' : 'rotate-ccw'"
                    [spin]="busy() === 'reopen'"
                    [size]="12"
                  ></app-icon>
                  Reabrir
                </button>
              }
              @if (canClose()) {
                <button
                  type="button"
                  class="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--color-border)] px-3 text-xs font-semibold text-[var(--color-text-primary)] hover:bg-primary/5 disabled:opacity-50"
                  [disabled]="busy() !== null"
                  (click)="action.emit('close')"
                >
                  <app-icon
                    [name]="busy() === 'close' ? 'loader-2' : 'circle-check'"
                    [spin]="busy() === 'close'"
                    [size]="12"
                  ></app-icon>
                  Cerrar
                </button>
              }
            </div>
          }
        </div>
      </header>

      <!-- QUI-1256: «Crear cliente» while nobody knows who is writing. -->
      <app-crm-conversation-customer
        [conversation]="c"
        [canLink]="canReply()"
        [canCreate]="canCreateCustomer()"
        (changed)="customerChanged.emit($event)"
      ></app-crm-conversation-customer>

      @if (showAgent() && (c.pending_actions ?? 0) > 0) {
        <app-crm-agent-pending-actions
          [conversationId]="c.id"
          [count]="c.pending_actions ?? 0"
          [canManage]="canReply()"
          (decided)="agentChanged.emit()"
        ></app-crm-agent-pending-actions>
      }

      <!-- Messages -->
      <div
        #scroller
        class="min-h-0 flex-1 overflow-y-auto bg-background px-3 py-4"
        aria-live="polite"
        aria-label="Mensajes"
      >
        @if (error()) {
          <app-empty-state
            size="sm"
            icon="triangle-alert"
            iconColor="error"
            title="No pudimos cargar los mensajes"
            [description]="error() ?? ''"
            [showActionButton]="false"
            [showRefreshButton]="true"
            (refreshClick)="retry.emit()"
          ></app-empty-state>
        } @else if (loading() && messages().length === 0) {
          <div
            class="flex items-center justify-center gap-2 py-10 text-sm text-[var(--color-text-secondary)]"
          >
            <app-icon name="loader-2" [size]="16" [spin]="true"></app-icon>
            Cargando mensajes…
          </div>
        } @else if (messages().length === 0) {
          <app-empty-state
            size="sm"
            icon="message-circle"
            title="Sin mensajes todavía"
            description="Escribe el primer mensaje o deja una nota para tu equipo."
            [showActionButton]="false"
          ></app-empty-state>
        } @else {
          @if (hasMore()) {
            <div class="mb-4 flex justify-center">
              <button
                type="button"
                class="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--color-border)] bg-surface px-3 text-xs font-semibold text-primary hover:bg-primary/5 disabled:opacity-50"
                [disabled]="loadingOlder()"
                (click)="loadOlder.emit()"
              >
                {{ loadingOlder() ? 'Cargando…' : 'Ver mensajes anteriores' }}
              </button>
            </div>
          }
          @for (group of groups(); track group.key) {
            <div class="my-3 flex items-center gap-3" role="separator">
              <span class="h-px flex-1 bg-[var(--color-border)]"></span>
              <span
                class="rounded-full border border-[var(--color-border)] bg-surface px-3 py-1 text-xs font-semibold capitalize text-[var(--color-text-secondary)]"
              >
                {{ group.label }}
              </span>
              <span class="h-px flex-1 bg-[var(--color-border)]"></span>
            </div>
            @for (message of group.messages; track message.id) {
              @if (message.channel === 'internal_note' && message.is_automatic) {
                <!-- QUI-1218: system notice (e.g. «Pago recibido»); the customer never gets it.
                     QUI-1558: a box like the note, with its own icon, colour and label. -->
                @let notice = systemNotice(message.body);
                <div class="my-2 flex justify-center" data-testid="system-message">
                  <div
                    class="w-full min-w-0 max-w-xl rounded-2xl border border-dashed border-success/25 bg-success/10 px-4 py-3"
                  >
                    <div class="mb-1 flex items-center gap-1 text-xs font-semibold text-success">
                      <app-icon name="circle-check" [size]="12"></app-icon>
                      <span data-testid="system-label">Aviso automático</span>
                      <span class="ml-auto shrink-0 font-normal text-[var(--color-text-secondary)]">{{ time(message.created_at) }}</span>
                    </div>
                    @if (notice.title) {
                      <p
                        class="mb-1 break-words text-sm font-semibold text-[var(--color-text-primary)]"
                        data-testid="system-title"
                      >{{ notice.title }}</p>
                    }
                    <p
                      class="whitespace-pre-wrap break-words text-sm text-[var(--color-text-primary)]"
                      data-testid="system-text"
                    >@if (message.order_id; as orderId) {<a
                        class="font-semibold text-success underline"
                        data-testid="order-link"
                        [routerLink]="['/admin/orders', orderId]"
                        >{{ notice.text }}</a
                      >} @else {<span>{{ notice.text }}</span>}</p>
                  </div>
                </div>
              } @else if (message.channel === 'internal_note') {
                <div
                  class="my-2 flex justify-center"
                  [class.crm-selectable]="canSelect(message)"
                  [class.crm-selected]="isSelected(message.id)"
                  [attr.data-message-id]="message.id"
                  (pointerdown)="onPress($event, message)"
                  (pointermove)="onPressMove($event)"
                  (pointerup)="cancelPress()"
                  (pointercancel)="cancelPress()"
                  (contextmenu)="onContextMenu($event, message)"
                  (click)="onMessageClick($event, message)"
                >
                  @if (canSelect(message)) {
                    <!-- QUI-1529: context for the AI, never part of the order. -->
                    <input
                      type="checkbox"
                      class="crm-select-box mr-2 mt-3 h-4 w-4 shrink-0 accent-[var(--color-primary)]"
                      [class.crm-select-box--on]="selecting()"
                      data-testid="select-note"
                      aria-label="Usar esta nota interna para entender los mensajes de la orden"
                      [checked]="isSelected(message.id)"
                      (click)="$event.stopPropagation()"
                      (change)="toggleSelected(message.id)"
                    />
                  }
                  <div
                    class="w-full min-w-0 max-w-xl rounded-2xl border border-dashed border-warning/25 bg-warning/10 px-4 py-3"
                  >
                    <div
                      class="mb-1 flex items-center gap-1 text-xs font-semibold text-warning"
                    >
                      <app-icon name="sticky-note" [size]="12"></app-icon>
                      Nota interna · {{ author(message) }}
                    </div>
                    <p
                      class="whitespace-pre-wrap break-words text-sm text-[var(--color-text-primary)]"
                    >
                      {{ message.body }}
                    </p>
                    <p class="mt-1 text-right text-xs text-[var(--color-text-secondary)]">
                      {{ time(message.created_at) }}
                    </p>
                  </div>
                </div>
              } @else if (isEmailCard(message)) {
                <div
                  class="my-1 flex"
                  [class.justify-end]="message.direction === 'outbound'"
                >
                  <app-crm-email-message-card
                    class="contents"
                    [message]="message"
                    (open)="openEmail.emit($event)"
                  ></app-crm-email-message-card>
                </div>
              } @else {
                <div
                  class="my-1 flex"
                  [class.justify-end]="message.direction === 'outbound'"
                  [class.crm-selectable]="canSelect(message)"
                  [class.crm-selected]="isSelected(message.id)"
                  [attr.data-message-id]="message.id"
                  (pointerdown)="onPress($event, message)"
                  (pointermove)="onPressMove($event)"
                  (pointerup)="cancelPress()"
                  (pointercancel)="cancelPress()"
                  (contextmenu)="onContextMenu($event, message)"
                  (click)="onMessageClick($event, message)"
                >
                  @if (canSelect(message)) {
                    <!-- QUI-1312: on a computer it shows with the pointer or the keyboard. -->
                    <input
                      type="checkbox"
                      class="crm-select-box mr-2 mt-3 h-4 w-4 shrink-0 accent-[var(--color-primary)]"
                      [class.crm-select-box--on]="selecting()"
                      data-testid="select-message"
                      aria-label="Seleccionar este mensaje para crear una orden"
                      [checked]="isSelected(message.id)"
                      (click)="$event.stopPropagation()"
                      (change)="toggleSelected(message.id)"
                    />
                  }
                  <div
                    class="min-w-0 max-w-xs rounded-2xl sm:max-w-md"
                    [class]="bubbleClass(message)"
                    data-testid="message-bubble"
                  >
                    @if (message.campaign; as campaign) {
                      <app-crm-message-campaign class="mb-1" [campaign]="campaign"></app-crm-message-campaign>
                    }
                    @if (message.template_name) {
                      <p
                        class="mb-1 inline-flex items-center gap-1 text-xs font-semibold text-[var(--color-text-secondary)]"
                      >
                        <app-icon name="file-text" [size]="12"></app-icon>
                        Plantilla {{ message.template_name }}
                      </p>
                    }
                    @for (media of message.media; track $index) {
                      <app-crm-message-media
                        class="mt-1 block"
                        [media]="media"
                        [locked]="selecting() && canSelect(message)"
                        (view)="viewing.set($event)"
                      ></app-crm-message-media>
                    }
                    @if (message.body) {
                      <p
                        class="whitespace-pre-wrap break-words text-sm text-[var(--color-text-primary)]"
                        [class.mt-1]="message.media.length > 0"
                      >
                        {{ message.body }}
                      </p>
                    }
                    @if (message.edited_at && message.body_before_edit && isEditOpen(message.id)) {
                      <p
                        class="mt-1 whitespace-pre-wrap break-words border-l-2 border-[var(--color-border)] pl-2 text-xs text-[var(--color-text-secondary)]"
                        [id]="'crm-before-edit-' + message.id"
                        data-testid="before-edit"
                      >Antes decía: {{ message.body_before_edit }}</p>
                    }
                    <div
                      class="mt-1 flex items-center justify-end gap-1 text-xs text-[var(--color-text-secondary)]"
                    >
                      @if (message.edited_at) {
                        @if (message.body_before_edit) {
                          <button
                            type="button"
                            class="-my-2 py-2 pl-2 underline decoration-dotted underline-offset-2 hover:text-[var(--color-text-primary)]"
                            data-testid="edited"
                            title="Ver lo que decía antes"
                            [attr.aria-expanded]="isEditOpen(message.id)"
                            [attr.aria-controls]="isEditOpen(message.id) ? 'crm-before-edit-' + message.id : null"
                            (pointerdown)="$event.stopPropagation()"
                            (click)="$event.stopPropagation(); toggleEdit(message.id)"
                          >editado</button>
                        } @else {
                          <span data-testid="edited">editado</span>
                        }
                        <span aria-hidden="true">·</span>
                      }
                      @if (message.is_ai) {
                        <span
                          class="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5 text-xs font-semibold text-text-secondary"
                          data-testid="ai-badge"
                          title="Lo envió la IA de un flujo"
                        >
                          <app-icon name="bot" [size]="12"></app-icon>
                          IA
                        </span>
                      }
                      @if (message.direction === 'outbound' && message.sent_by && !message.campaign) {
                        <span class="truncate">{{ author(message) }} ·</span>
                      }
                      <span>{{ time(message.created_at) }}</span>
                      @if (message.direction === 'outbound') {
                        <span
                          class="inline-flex items-center gap-0.5"
                          [class.text-primary]="message.status === 'read'"
                          [class.text-error]="message.status === 'failed' || message.status === 'bounced'"
                          [attr.title]="statusLabel(message)"
                        >
                          <app-icon [name]="statusIcon(message)" [size]="12"></app-icon>
                          <span>{{ statusLabel(message) }}</span>
                        </span>
                      }
                    </div>
                    @if (message.status === 'queued' && message.waits_until) {
                      <p class="mt-1 text-xs text-text-secondary" data-testid="advertising-wait">
                        Es publicidad: sale el {{ colombiaTime(message.waits_until) }}, el siguiente horario permitido.
                      </p>
                    }
                    @if (message.status === 'failed' && (message.status_reason || message.error_message); as reason) {
                      <p class="mt-1 text-xs text-error" data-testid="failure-reason">{{ reason }}</p>
                    }
                  </div>
                </div>
              }
            }
          }
        }
      </div>

      @if (selecting()) {
        <!-- QUI-1312: messages chosen to create an order. -->
        <div
          class="flex flex-wrap items-center gap-2 border-t border-[var(--color-border)] bg-surface px-3 py-2"
          role="region"
          aria-label="Mensajes seleccionados"
          data-testid="selection-bar"
        >
          <button
            type="button"
            class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-[var(--color-text-secondary)] hover:bg-primary/10"
            aria-label="Quitar la selección"
            (click)="clearSelection()"
          >
            <app-icon name="x" [size]="16"></app-icon>
          </button>
          <span class="min-w-0 flex-1 text-sm text-[var(--color-text-primary)]" aria-live="polite" data-testid="selection-count">
            {{ selectionLabel() }}
            @if (onlyNotes()) {
              <span class="block text-xs text-[var(--color-text-secondary)]" data-testid="only-notes">
                Elige también un mensaje del cliente.
              </span>
            }
          </span>
          <button
            type="button"
            class="inline-flex h-10 shrink-0 items-center gap-1 rounded-full border border-[var(--color-border)] px-3 text-xs font-semibold text-[var(--color-text-primary)] hover:bg-primary/5"
            data-testid="copy-selection"
            (click)="copySelection()"
          >
            Copiar
          </button>
          <button
            type="button"
            class="inline-flex h-10 shrink-0 items-center gap-1 rounded-full bg-primary px-4 text-sm font-semibold text-[var(--color-text-on-primary)] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            data-testid="create-order-from-chat"
            [disabled]="onlyNotes()"
            (click)="orderOpen.set(true)"
          >
            <app-icon name="shopping-bag" [size]="14"></app-icon>
            Crear orden ({{ selectedIds().length }})
          </button>
        </div>
      }

      @if (orderOpen()) {
        @defer (on immediate) {
          <app-crm-chat-order-modal
            [conversation]="c"
            [messages]="messages()"
            [initialIds]="selectedIds()"
            [canCreateCustomer]="canCreateCustomer()"
            (closed)="orderOpen.set(false)"
            (created)="onOrderCreated()"
            (customerChanged)="customerChanged.emit($event)"
          ></app-crm-chat-order-modal>
        } @error {
          <p
            class="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-border)] bg-surface px-3 py-2 text-sm text-error"
            role="alert"
            data-testid="order-window-failed"
          >
            No se pudo abrir la orden. Revisa la conexión y recarga la página.
            <button type="button" class="min-h-10 font-semibold underline" (click)="orderOpen.set(false)">
              Cerrar
            </button>
          </p>
        }
      }

      @if (viewing(); as view) {
        <app-crm-media-viewer [view]="view" (closed)="viewing.set(null)"></app-crm-media-viewer>
      }

      <app-crm-message-composer
        [conversation]="c"
        [canReply]="canReply()"
        (sent)="sent.emit($event)"
      ></app-crm-message-composer>
    </div>
  `,
  styles: [
    `
      /*
       * QUI-1251 · The header lays out by the width of its pane, not of the
       * viewport: the pane is narrow on a phone and also beside the list on a
       * small desktop. Narrow (default): row 1 back + avatar + name + «⋯» menu,
       * row 2 status chips, row 3 contact data at full width. From 38rem inside
       * the header: the desktop row (name and chips, data below, labelled
       * buttons). 38rem keeps that row at 1280 px with the sidebar open (about
       * 640px inside the header) and below it the column would get too narrow.
       * «relative z-10» on the header keeps the menu above the messages.
       */
      .crm-thread-head {
        container-type: inline-size;
      }
      .crm-thread-head__bar {
        @apply gap-x-2;
      }
      .crm-thread-head__info,
      .crm-thread-head__line {
        @apply contents;
      }
      .crm-thread-head__name {
        @apply flex-1;
      }
      .crm-thread-head__chips {
        @apply order-1 flex basis-full;
      }
      .crm-thread-head__meta {
        @apply order-2 basis-full;
      }
      .crm-thread-head__actions {
        @apply hidden;
      }

      /* QUI-1312 · Messages the person can turn into an order. */
      .crm-select-box {
        @apply opacity-0;
      }
      .crm-selectable:hover .crm-select-box,
      .crm-select-box:focus-visible,
      .crm-select-box--on {
        @apply opacity-100;
      }
      .crm-selected {
        @apply rounded-xl bg-primary/10;
      }
      /* On a phone the box takes no room until a long press starts selecting,
         and the press does not also start the text selection of the system. */
      @media (hover: none) {
        .crm-select-box:not(.crm-select-box--on) {
          @apply sr-only;
        }
        .crm-selectable {
          -webkit-touch-callout: none;
          -webkit-user-select: none;
          user-select: none;
        }
      }

      /* QUI-1338 · Writing with the on-screen keyboard: only the name row. */
      .crm-thread-head--condensed .crm-thread-head__chips,
      .crm-thread-head--condensed .crm-thread-head__meta {
        @apply hidden;
      }

      @container (min-width: 38rem) {
        .crm-thread-head__bar {
          @apply gap-x-3;
        }
        .crm-thread-head__info {
          @apply block;
        }
        .crm-thread-head__line {
          @apply flex;
        }
        .crm-thread-head__name {
          @apply contents;
        }
        .crm-thread-head__chips {
          @apply contents;
        }
        .crm-thread-head__meta {
          @apply mt-1;
        }
        .crm-thread-head__menu {
          @apply hidden;
        }
        .crm-thread-head__actions {
          @apply flex;
        }
      }
    `,
  ],
})
export class ConversationThreadComponent {
  readonly conversation = input.required<CrmConversation>();
  readonly messages = input.required<CrmMessage[]>();
  readonly loading = input(false);
  readonly loadingOlder = input(false);
  readonly hasMore = input(false);
  readonly error = input<string | null>(null);
  readonly canReply = input(false);
  readonly canAssign = input(false);
  /** QUI-1256 · Answers the inbox and may create customers. */
  readonly canCreateCustomer = input(false);
  /** QUI-1312 · Answers the inbox and may create orders in the POS. */
  readonly canCreateOrder = input(false);
  readonly busy = input<ThreadAction | null>(null);
  /** QUI-1338 · The on-screen keyboard is open: the header keeps the name only. */
  readonly condensed = input(false);

  readonly back = output<void>();
  readonly retry = output<void>();
  readonly loadOlder = output<void>();
  readonly action = output<ThreadAction>();
  readonly sent = output<CrmMessage>();
  /** QUI-1215 · An AI action was decided: the page re-reads the chat. */
  readonly agentChanged = output<void>();
  /** QUI-1256 · The conversation was linked to a customer. */
  readonly customerChanged = output<CrmConversation>();
  /** QUI-1312 · An order was created from the chat: the page re-reads it. */
  readonly orderCreated = output<void>();
  /** Opens the detail of a sent email (QUI-1198). */
  readonly openEmail = output<number>();

  // ── QUI-1312 · Messages chosen to create an order ─────────────────────────
  private readonly toast = inject(ToastService);
  protected readonly selectedIds = signal<number[]>([]);
  protected readonly selecting = computed(() => this.selectedIds().length > 0);
  /** QUI-1529 · Internal notes chosen as context. */
  private readonly selectedNotes = computed(() => {
    const ids = this.selectedIds();
    return this.messages().filter((message) => isInternalNote(message) && ids.includes(message.id))
      .length;
  });
  /** A note explains a message: alone it is not an order. */
  protected readonly onlyNotes = computed(
    () => this.selecting() && this.selectedNotes() === this.selectedIds().length,
  );
  protected readonly selectionLabel = computed(() => {
    const notes = this.selectedNotes();
    const messages = this.selectedIds().length - notes;
    return [
      messages || !notes ? (messages === 1 ? '1 mensaje' : `${messages} mensajes`) : '',
      notes ? (notes === 1 ? '1 nota interna' : `${notes} notas internas`) : '',
    ]
      .filter(Boolean)
      .join(' y ');
  });
  protected readonly orderOpen = signal(false);
  /** QUI-1517 · Edited messages showing what they said before. */
  private readonly openEdits = signal<number[]>([]);
  /** QUI-1524 · Photo, video or PDF open in full screen. */
  protected readonly viewing = signal<MediaView | null>(null);
  private press: { timer: ReturnType<typeof setTimeout>; x: number; y: number } | null = null;
  /** The click that ends a long press must not undo it. */
  private pressed = false;
  private readonly conversationId = computed(() => this.conversation().id);

  private readonly scroller = viewChild<ElementRef<HTMLElement>>('scroller');

  protected readonly title = computed(() => conversationTitle(this.conversation()));
  protected readonly contact = computed(() => contactLabel(this.conversation()));
  protected readonly avatar = computed(() => initials(this.title()));
  protected readonly assignee = computed(() =>
    personName(this.conversation().assigned_user),
  );
  protected readonly channel = computed(
    () => CHANNEL_META[this.conversation().channel] ?? CHANNEL_META.whatsapp,
  );
  protected readonly statusMeta = computed(
    () =>
      CONVERSATION_STATUS_META[this.conversation().status] ??
      CONVERSATION_STATUS_META.open,
  );
  /** QUI-1215 · Only WhatsApp chats an AI of a flow attends. */
  protected readonly showAgent = computed(() => {
    const c = this.conversation();
    return c.channel === 'whatsapp' && !!c.agent_state;
  });
  protected readonly repliesLabel = computed(() => {
    const state = this.conversation().agent_state;
    if (!state || state.replies_cap === null || state.replies_cap === undefined) return '';
    return `Respuestas de IA: ${state.replies_count} de ${state.replies_cap}`;
  });
  /** QUI-1251 · One rule per action, shared by the «⋯» menu and the buttons. */
  protected readonly canPauseAgent = computed(
    () =>
      this.showAgent() && this.canReply() && this.conversation().agent_state?.status === 'active',
  );
  protected readonly canResumeAgent = computed(
    () =>
      this.showAgent() && this.canReply() && this.conversation().agent_state?.status !== 'active',
  );
  protected readonly canReopen = computed(
    () => this.canReply() && this.conversation().status === 'closed',
  );
  protected readonly canClose = computed(
    () => this.canReply() && this.conversation().status !== 'closed',
  );
  protected readonly hasActions = computed(
    () => this.conversation().unread_count > 0 || this.canAssign() || this.canReply(),
  );
  protected readonly menuItem =
    'flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-text-primary hover:bg-primary/5 disabled:cursor-not-allowed disabled:opacity-50';
  protected readonly groups = computed(() => groupByDay(this.messages()));
  private readonly lastMessageId = computed(
    () => this.messages()[this.messages().length - 1]?.id ?? null,
  );

  protected adName(ad: CrmAdRef): string {
    return adLabel(ad);
  }

  protected readonly adUrl = safeAdUrl;

  protected readonly windowLabel = computed(() => {
    const c = this.conversation();
    if (!c.window_open || !c.window_expires_at) return 'Ventana de 24 h cerrada';
    return `Ventana abierta hasta ${timeLabel(c.window_expires_at)}`;
  });

  constructor() {
    // Another chat, or no longer allowed: the selection starts over.
    effect(() => {
      this.conversationId();
      this.canCreateOrder();
      untracked(() => {
        this.cancelPress();
        this.orderOpen.set(false);
        this.selectedIds.set([]);
        this.openEdits.set([]);
        this.viewing.set(null);
      });
    });
    inject(DestroyRef).onDestroy(() => this.cancelPress());
    // Stick to the newest message when one arrives (older pages keep position).
    effect(() => {
      const last = this.lastMessageId();
      const element = this.scroller()?.nativeElement;
      if (last === null || !element) return;
      untracked(() =>
        requestAnimationFrame(() => {
          element.scrollTop = element.scrollHeight;
        }),
      );
    });
    // QUI-1338 · When the keyboard opens the list gets shorter: whoever was
    // reading the last message keeps seeing it.
    effect((onCleanup) => {
      const element = this.scroller()?.nativeElement;
      if (!element) return;
      let atEnd = true;
      const onScroll = () => {
        atEnd = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
      };
      const observer = new ResizeObserver(() => {
        if (atEnd) element.scrollTop = element.scrollHeight;
      });
      element.addEventListener('scroll', onScroll, { passive: true });
      observer.observe(element);
      onCleanup(() => {
        observer.disconnect();
        element.removeEventListener('scroll', onScroll);
      });
    });
  }

  protected canSelect(message: CrmMessage): boolean {
    return this.canCreateOrder() && canChooseForOrder(message);
  }

  protected isSelected(id: number): boolean {
    return this.selectedIds().includes(id);
  }

  protected toggleSelected(id: number): void {
    const ids = this.selectedIds();
    if (ids.includes(id)) {
      this.selectedIds.set(ids.filter((value) => value !== id));
    } else if (ids.length >= MAX_ORDER_MESSAGES) {
      this.toast.info(`Puedes elegir hasta ${MAX_ORDER_MESSAGES} entre mensajes y notas.`);
    } else {
      this.selectedIds.set([...ids, id]);
    }
  }

  protected clearSelection(): void {
    this.selectedIds.set([]);
  }

  /** Touch: resting the finger starts the selection, then a tap is enough. */
  protected onPress(event: PointerEvent, message: CrmMessage): void {
    this.pressed = false;
    this.cancelPress();
    if (event.pointerType === 'mouse' || this.selecting() || !this.canSelect(message)) return;
    this.press = {
      x: event.clientX,
      y: event.clientY,
      timer: setTimeout(() => {
        this.press = null;
        this.pressed = true;
        this.toggleSelected(message.id);
      }, LONG_PRESS_MS),
    };
  }

  protected onPressMove(event: PointerEvent): void {
    if (!this.press) return;
    const moved = Math.hypot(event.clientX - this.press.x, event.clientY - this.press.y);
    if (moved > LONG_PRESS_SLOP) this.cancelPress();
  }

  protected cancelPress(): void {
    if (this.press) clearTimeout(this.press.timer);
    this.press = null;
  }

  /** The menu a phone opens on a long press; the mouse keeps its own. */
  protected onContextMenu(event: Event, message: CrmMessage): void {
    if ((this.press || this.pressed) && this.canSelect(message)) event.preventDefault();
  }

  protected onMessageClick(event: Event, message: CrmMessage): void {
    if (this.pressed) {
      this.pressed = false;
      event.preventDefault();
      return;
    }
    if (!this.selecting() || !this.canSelect(message)) return;
    event.preventDefault();
    this.toggleSelected(message.id);
  }

  protected bubbleClass(message: CrmMessage): string {
    if (message.direction !== 'outbound') {
      return isStickerOnly(message) ? '' : 'border px-3 py-2 border-[var(--color-border)] bg-surface';
    }
    if (message.status === 'failed' || message.status === 'bounced') {
      return 'border px-3 py-2 border-error/25 bg-error/10';
    }
    return isStickerOnly(message) ? '' : 'border px-3 py-2 border-primary/25 bg-primary/10';
  }

  protected isEditOpen(id: number): boolean {
    return this.openEdits().includes(id);
  }

  protected toggleEdit(id: number): void {
    this.openEdits.update((ids) =>
      ids.includes(id) ? ids.filter((open) => open !== id) : [...ids, id],
    );
  }

  protected async copySelection(): Promise<void> {
    const text = this.messages()
      .filter((message) => this.isSelected(message.id) && message.body)
      .map((message) => message.body)
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      this.toast.success('Texto copiado');
    } catch {
      this.toast.error('No se pudo copiar el texto.');
    }
  }

  protected onOrderCreated(): void {
    this.orderOpen.set(false);
    this.selectedIds.set([]);
    this.orderCreated.emit();
  }

  /** Closes the «⋯» menu (focus back on it) and runs the action like its button. */
  protected runFromMenu(action: ThreadAction, menu: DropdownComponent): void {
    menu.close(true);
    this.action.emit(action);
  }

  protected readonly systemNotice = systemNotice;

  protected time(iso: string): string {
    return timeLabel(iso);
  }

  protected author(message: CrmMessage): string {
    return personName(message.sent_by) || 'Equipo';
  }

  /** Emails recorded with their metadata (QUI-1198) render as an email card. */
  protected isEmailCard(message: CrmMessage): boolean {
    return (
      message.channel === 'email' &&
      Boolean(message.subject || message.origin || message.from_address)
    );
  }

  protected readonly colombiaTime = formatColombiaDateTime;

  protected statusIcon(message: CrmMessage): string {
    return MESSAGE_STATUS_META[message.status]?.icon ?? 'clock';
  }

  protected statusLabel(message: CrmMessage): string {
    return MESSAGE_STATUS_META[message.status]?.label ?? message.status;
  }
}
