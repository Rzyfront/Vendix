import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { outputFromObservable, takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { Subscription, firstValueFrom } from 'rxjs';
import { filter, map, switchMap } from 'rxjs/operators';

import { VexiRealtimeService } from '../../../../../core/services/vexi-realtime.service';
import { VexiVoicePipelineService } from '../../../../../core/services/vexi-voice-pipeline.service';
import { PanelVoicePreferencesService } from '../../../../../core/services/panel-voice-preferences.service';
import { PanelVoiceTestService } from '../../../../../core/services/panel-voice-test.service';
import { PanelMessageReadoutService } from '../../../../../core/services/panel-message-readout.service';
import { VoiceModeSelectorComponent } from '../../../../../shared/components/voice-mode-selector/voice-mode-selector.component';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { PLAN_CATALOG_ROUTE } from '../../../../../core/services/menu-filter.service';
import {
  SubscriptionAccessService,
  type AiPoolStatusView,
} from '../../../../../core/services/subscription-access.service';
import { AiTopupModalComponent } from '../../subscription/components/ai-topup/ai-topup-modal.component';
import {
  VexDesignAiMeterComponent,
  VexDesignNoBalanceComponent,
  vexDesignAiBalance,
  vexDesignCanTopup,
} from './vex-design-ai-balance.component';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { VexPanelPresenceService } from '../../../../../shared/components/vex-floating-avatar/vex-panel-presence.service';
import type { AppPageDocument } from '../templates';
import { VexApiService } from '../../vex/services/vex-api.service';
import { AppMediaService } from '../services/app-media.service';
import {
  DESIGN_CHAT_DEFAULT_PHOTO_PROMPT,
  DESIGN_CHAT_MAX_PHOTOS,
  mergeDesignChatPhotos,
} from './vex-design-attachments';
import type { PageAppKind } from '../templates';
import {
  DesignChatAppKind,
  VexDesignChatService,
  VexDesignChatTransport,
  VexDesignDocument,
  cloneDesignDocument,
  VexDesignStreamChunk,
} from '../services/vex-design-chat.service';

/** Prefijo de los turnos de audio de este chat en el pipeline de voz compartido. */
const DESIGN_TURN_PREFIX = 'vex-design-msg:';

/** Code of the 429 the backend sends when the store's AI pool is exhausted. */
export const AI_POOL_EXHAUSTED_CODE = 'AI_POOL_001';
/** Shown when the AI balance runs out while Vex is working on a turn. */
export const AI_POOL_PROPOSAL_READY_MESSAGE =
  'Dejé una propuesta lista, pero se agotó el cupo de IA antes de terminar.';
export const AI_POOL_MID_TURN_MESSAGE = 'Tu tienda alcanzó el tope de IA de su plan mientras Vex trabajaba.';
export type { VexDesignAiBalance } from './vex-design-ai-balance.component';

/** QUI-1091: propuesta de logo de la tienda en línea (cambio sensible, se confirma aparte). */
export interface VexDesignStoreLogoProposal {
  proposalId: string;
  mediaId: number;
  summary: string;
  previewUrl: string | null;
  status: 'pending' | 'applying' | 'applied' | 'dismissed';
}

export type VexDesignProposalStatus = 'pending' | 'applied' | 'discarded';

export interface VexDesignChangeProposal {
  /** Documento validado resultante de los cambios de este mensaje. */
  document: VexDesignDocument;
  /** Borrador previo al mensaje para revertir al pulsar «Descartar». */
  previousDocument: VexDesignDocument;
  /** Resumen legible en español (ej. «Portada: fondo oscuro; imagen de la galería»). */
  summary: string;
  /** Último bloque tocado (`hero` o id de bloque) para resaltarlo en la vista previa. */
  touchedBlockId: string | null;
  status: VexDesignProposalStatus;
}

export interface VexDesignChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  proposal?: VexDesignChangeProposal;
  streaming?: boolean;
  error?: boolean;
  /** Nombres de las fotos adjuntas a este mensaje del usuario. */
  attachments?: string[];
  /** QUI-1091: logo de la tienda en línea que Vex propone; se aplica solo al confirmar. */
  storeLogo?: VexDesignStoreLogoProposal;
}

export interface VexDesignApplyEvent<T extends VexDesignDocument = AppPageDocument> {
  document: T;
  touchedBlockId: string | null;
  summary: string;
}

export interface VexDesignDiscardEvent<T extends VexDesignDocument = AppPageDocument> {
  document: T;
  touchedBlockId: string | null;
}

/**
 * QUI-1199 (S9, D14): the latest pending proposal, so the host shows it in its
 * own preview before the person decides. `null` once it is applied,
 * discarded or out of date.
 */
export interface VexDesignPreviewEvent<T extends VexDesignDocument = AppPageDocument> {
  document: T;
  summary: string;
  touchedBlockId: string | null;
}

/**
 * Texts a host can swap so the same panel talks about something else than an
 * app page (QUI-1132: WhatsApp templates). Everything is optional: without it
 * the panel keeps the Apps copy.
 */
export interface VexDesignChatCopy {
  /** «Ideas para empezar» buttons. */
  ideas?: readonly string[];
  emptyTitle?: string;
  emptyHint?: string;
  placeholder?: string;
  /** Step label per tool name while Vex works. */
  toolLabels?: Readonly<Record<string, string>>;
  /**
   * Fixed note under the header: what «Aplicar» does in this editor (QUI-1199
   * D14: saves a version) or a channel rule (WhatsApp: Meta approval again).
   */
  notice?: string;
  /**
   * Title of the button that reverts an already applied change when the
   * editor saved a version on «Aplicar» (template editors): it only moves the
   * editor back, the saved version stays in Historial.
   */
  appliedDiscardTitle?: string;
}

const SUGGESTIONS: Record<DesignChatAppKind, readonly string[]> = {
  product_page: [
    'Pon la portada con fondo oscuro y estilo elegante',
    'Aplica el estilo Boutique editorial a la página',
    'Agrega una sección de preguntas frecuentes',
  ],
  service_page: [
    'Aplica el estilo Belleza y bienestar',
    'Cambia el título de la portada para invitar a reservar',
    'Agrega una sección de testimonios de clientes',
  ],
  booking: [
    'Aplica el estilo Hospitalidad cálida',
    'Pon la portada con estilo oscuro moderno',
    'Agrega una sección de comodidades del hotel',
  ],
  store_home: [
    'Ponla con los colores de mi tienda',
    'Cambia el título de la portada para invitar a comprar',
    'Usa esta foto como logo de la tienda',
  ],
  landing: [
    'Pon el formulario antes de las preguntas frecuentes',
    'Agrega una sección de preguntas frecuentes',
    'Cambia los colores de la landing a un estilo más cálido',
  ],
};

/**
 * Apps F4 — panel lateral de chat de diseño con Vex dentro del editor de apps.
 *
 * Mantiene el mismo lenguaje visual del editor, no bloquea las demás columnas,
 * soporta foco automático al abrir, cierre con Esc, región `aria-live` para
 * lectores de pantalla, botón «Detener» durante el streaming, y acciones
 * «Aplicar» / «Descartar» por mensaje con resumen legible.
 */
@Component({
  selector: 'app-vex-design-chat-panel',
  standalone: true,
  imports: [
    IconComponent,
    ButtonComponent,
    AiTopupModalComponent,
    VexDesignAiMeterComponent,
    VexDesignNoBalanceComponent,
    VoiceModeSelectorComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(keydown.escape)': 'onEscape($event)',
  },
  template: `
    <aside
      class="flex h-full min-h-0 flex-col rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)]"
      role="region"
      aria-label="Chat de diseño con Vex"
      data-testid="vex-design-chat-panel"
    >
      <!-- Estado accesible anunciado a lectores de pantalla -->
      <div class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="vex-design-live-status">
        {{ liveStatus() }}
      </div>

      <!-- Cabecera del panel -->
      <header class="flex items-center justify-between gap-2 border-b border-[var(--color-border)] px-3 py-2.5">
        <div class="flex min-w-0 items-center gap-2">
          <span class="vx-ai-badge-soft inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold">
            <app-icon name="sparkles" [size]="12" />
            Vex
          </span>
          <h2 class="truncate text-sm font-semibold text-[var(--color-text-primary)]">
            Diseño asistido
          </h2>
        </div>

        <div class="flex items-center gap-1">
          @if (hasAppliedChanges()) {
            <button
              type="button"
              class="inline-flex items-center gap-1 rounded-md border border-[var(--color-border)] px-2 py-1 text-[11px] font-medium text-[var(--color-text-secondary)] hover:bg-[var(--color-background)] hover:text-[var(--color-text-primary)]"
              [disabled]="streaming()"
              (click)="resetAll()"
              title="Revertir todos los cambios al documento previo a esta conversación"
              data-testid="vex-design-reset-all"
            >
              <app-icon name="rotate-ccw" [size]="12" />
              Descartar todo
            </button>
          }
          <button
            type="button"
            class="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-[var(--color-background)] hover:text-[var(--color-text-primary)]"
            [class.bg-[var(--color-background)]]="voiceSettingsOpen()"
            [class.text-[var(--color-primary)]]="voiceSettingsOpen()"
            [attr.aria-expanded]="voiceSettingsOpen()"
            aria-label="Configurar voz de lectura"
            title="Voz de lectura en este equipo"
            (click)="voiceSettingsOpen.set(!voiceSettingsOpen())"
            data-testid="vex-design-voice-settings-toggle"
          >
            <app-icon name="volume-2" [size]="15" />
          </button>
          <button
            type="button"
            class="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-[var(--color-background)] hover:text-[var(--color-text-primary)]"
            aria-label="Cerrar chat de diseño"
            (click)="close.emit()"
            data-testid="vex-design-close"
          >
            <app-icon name="x" [size]="15" />
          </button>
        </div>
      </header>

      @if (voiceSettingsOpen()) {
        <div
          class="max-h-[55%] overflow-y-auto border-b border-[var(--color-border)] bg-[var(--color-background)] px-3 py-3"
          data-testid="vex-design-voice-settings"
        >
          <app-voice-mode-selector
            ariaLabel="Modo de voz de lectura en el editor de diseño"
            [mode]="panelVoice.mode()"
            [voiceURI]="panelVoice.voiceURI()"
            [rate]="panelVoice.rate()"
            [volume]="panelVoice.volume()"
            [testing]="panelVoiceTest.testing()"
            [activeSource]="panelVoice.activeSource()"
            [notice]="panelVoiceTest.notice() ?? panelVoice.fallbackNotice()"
            (modeChange)="panelVoice.setMode($event)"
            (voiceURIChange)="panelVoice.setVoiceURI($event)"
            (rateChange)="panelVoice.setRate($event)"
            (volumeChange)="panelVoice.setVolume($event)"
            (testRequested)="panelVoiceTest.test('vex')"
          />
        </div>
      }

      <!-- Cupo de IA de la tienda (el mismo pool de todas las funciones de IA) -->
      @if (aiBalance(); as balance) {
        <app-vex-design-ai-meter [balance]="balance" />
      }

      @if (copy()?.notice; as notice) {
        <p
          class="flex items-start gap-1.5 border-b border-[var(--color-border)] px-3 py-2 text-[11px] text-[var(--color-text-secondary)]"
          data-testid="vex-design-notice"
        >
          <app-icon name="info" [size]="12" class="mt-0.5 shrink-0" />
          <span>{{ notice }}</span>
        </p>
      }

      <!-- Historial / estado vacío -->
      <div
        #messagesContainer
        class="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3"
        data-testid="vex-design-messages"
      >
        @if (messages().length === 0) {
          <div class="space-y-3 py-4" data-testid="vex-design-empty">
            <div class="vx-ai-surface rounded-xl p-3">
              <p class="text-xs font-semibold text-[var(--color-text-primary)]">
                {{ copy()?.emptyTitle ?? 'Cuéntale a Vex cómo quieres ver tu página' }}
              </p>
              <p class="mt-1 text-xs text-[var(--color-text-secondary)]">
                {{ copy()?.emptyHint ?? 'Cada cambio modifica solo tu borrador para que lo veas en la vista previa y decidas si aplicarlo o descartarlo. Nada se guarda ni se publica solo.' }}
              </p>
            </div>

            <div class="space-y-1.5">
              <p class="text-[11px] font-medium text-[var(--color-text-secondary)]">Ideas para empezar</p>
              @for (suggestion of suggestions(); track suggestion) {
                <button
                  type="button"
                  class="block w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-background)] px-3 py-2 text-left text-xs text-[var(--color-text-primary)] transition-colors hover:border-[var(--color-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                  [disabled]="composerLocked()"
                  (click)="sendPrompt(suggestion)"
                  data-testid="vex-design-suggestion"
                >
                  {{ suggestion }}
                </button>
              }
            </div>
          </div>
        } @else {
          @for (msg of messages(); track msg.id) {
            <div
              class="flex flex-col gap-1.5"
              [class.items-end]="msg.role === 'user'"
              [class.items-start]="msg.role === 'assistant'"
              [attr.data-testid]="'vex-design-msg-' + msg.role"
            >
              <div
                class="max-w-[92%] rounded-xl px-3 py-2 text-xs leading-relaxed"
                [class]="msg.role === 'user'
                  ? 'bg-[var(--color-primary)] text-[var(--color-text-on-primary,#fff)]'
                  : msg.error
                    ? 'border border-[var(--color-error,#dc2626)] bg-[var(--color-background)] text-[var(--color-error,#dc2626)]'
                    : 'border border-[var(--color-border)] bg-[var(--color-background)] text-[var(--color-text-primary)]'"
              >
                @if (msg.streaming && !msg.content) {
                  <span class="inline-flex items-center gap-2 text-[var(--color-text-secondary)]">
                    <span class="vx-ai-dot-pulse inline-block h-2 w-2 rounded-full" aria-hidden="true"></span>
                    {{ activeStepLabel() || 'Vex está preparando el cambio…' }}
                  </span>
                } @else {
                  <p class="whitespace-pre-wrap break-words">{{ msg.content }}</p>
                }
                @if (msg.attachments?.length) {
                  <p
                    class="mt-1 flex items-center gap-1 text-[10px] opacity-90"
                    data-testid="vex-design-msg-attachments"
                  >
                    <app-icon name="paperclip" [size]="11" />
                    {{ msg.attachments!.length }}
                    {{ msg.attachments!.length === 1 ? 'foto' : 'fotos' }}:
                    {{ msg.attachments!.join(', ') }}
                  </p>
                }
              </div>

              @if (msg.role === 'assistant' && !msg.streaming && !msg.error && msg.content.trim()) {
                <button
                  type="button"
                  class="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-secondary)] transition-colors hover:text-[var(--color-text-primary)]"
                  [attr.aria-pressed]="speakingMessageId() === msg.id"
                  [attr.aria-label]="
                    loadingAudioMessageId() === msg.id
                      ? 'Cancelar generación de audio'
                      : speakingMessageId() === msg.id
                        ? 'Detener lectura de este mensaje'
                        : 'Escuchar este mensaje'
                  "
                  (click)="toggleListen(msg)"
                  data-testid="vex-design-listen"
                >
                  @if (loadingAudioMessageId() === msg.id) {
                    <app-icon name="loader-2" [size]="13" [spin]="true" />
                    <span>Generando audio…</span>
                  } @else if (speakingMessageId() === msg.id) {
                    <app-icon name="square" [size]="11" />
                    <span>Detener</span>
                  } @else {
                    <app-icon name="volume-2" [size]="13" />
                    <span>Escuchar</span>
                  }
                </button>
              }

              @if (msg.proposal; as proposal) {
                <div
                  class="w-full rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-2.5 text-xs shadow-sm"
                  data-testid="vex-design-proposal"
                  [attr.data-status]="proposal.status"
                >
                  <div class="flex items-start justify-between gap-2">
                    <p class="font-medium text-[var(--color-text-primary)]" data-testid="vex-design-proposal-summary">
                      {{ proposal.summary }}
                    </p>
                    @if (proposal.status === 'applied') {
                      <span class="shrink-0 rounded-full bg-[var(--color-background)] px-2 py-0.5 text-[10px] font-semibold text-[var(--color-success,#16a34a)]">
                        Aplicado
                      </span>
                    } @else if (proposal.status === 'discarded') {
                      <span class="shrink-0 rounded-full bg-[var(--color-background)] px-2 py-0.5 text-[10px] font-medium text-[var(--color-text-secondary)]">
                        Descartado
                      </span>
                    }
                  </div>

                  <div class="mt-2 flex flex-wrap items-center gap-2">
                    @if (canApplyProposal(msg)) {
                      <button
                        type="button"
                        class="inline-flex items-center gap-1 rounded-lg bg-[var(--color-primary)] px-2.5 py-1 text-[11px] font-semibold text-[var(--color-text-on-primary,#fff)] hover:opacity-90 disabled:opacity-50"
                        [disabled]="streaming()"
                        (click)="applyProposal(msg.id)"
                        data-testid="vex-design-apply"
                      >
                        <app-icon name="check" [size]="12" />
                        Aplicar
                      </button>
                    } @else if (proposal.status === 'pending') {
                      <span
                        class="text-[10px] font-medium text-[var(--color-text-secondary)]"
                        data-testid="vex-design-stale"
                      >
                        Propuesta desactualizada
                      </span>
                    }
                    <button
                      type="button"
                      class="inline-flex items-center gap-1 rounded-lg border border-[var(--color-border)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-background)] disabled:opacity-50"
                      [disabled]="streaming() || !canDiscardProposal(msg)"
                      [title]="
                        proposal.status === 'applied' && msg.id !== latestAppliedMessageId()
                          ? 'Descarta primero el cambio más reciente'
                          : proposal.status === 'pending'
                            ? 'Descartar esta propuesta sin cambiar el borrador'
                            : (copy()?.appliedDiscardTitle ?? 'Revertir este cambio en el borrador')
                      "
                      (click)="discardProposal(msg.id)"
                      data-testid="vex-design-discard"
                    >
                      <app-icon name="rotate-ccw" [size]="12" />
                      Descartar
                    </button>
                  </div>
                </div>
              }

              @if (msg.storeLogo; as logo) {
                <div
                  class="w-full rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-2.5 text-xs shadow-sm"
                  data-testid="vex-design-store-logo"
                  [attr.data-status]="logo.status"
                >
                  <div class="flex items-start gap-2">
                    @if (logo.previewUrl) {
                      <img [src]="logo.previewUrl" alt="Logo propuesto" class="h-10 w-10 shrink-0 rounded-md border border-[var(--color-border)] object-contain" />
                    }
                    <div class="min-w-0">
                      <p class="font-medium text-[var(--color-text-primary)]">{{ logo.summary }}</p>
                      <p class="mt-0.5 text-[11px] text-[var(--color-text-secondary)]">
                        Es el logo de tu tienda: también se ve en el panel. No cambia hasta que confirmes.
                      </p>
                    </div>
                  </div>
                  <div class="mt-2 flex flex-wrap items-center gap-2">
                    @if (logo.status === 'applied') {
                      <span class="rounded-full bg-[var(--color-background)] px-2 py-0.5 text-[10px] font-semibold text-[var(--color-success,#16a34a)]">
                        Logo actualizado
                      </span>
                    } @else if (logo.status === 'dismissed') {
                      <span class="rounded-full bg-[var(--color-background)] px-2 py-0.5 text-[10px] font-medium text-[var(--color-text-secondary)]">
                        Descartado
                      </span>
                    } @else {
                      <button
                        type="button"
                        class="inline-flex items-center gap-1 rounded-lg bg-[var(--color-primary)] px-2.5 py-1 text-[11px] font-semibold text-[var(--color-text-on-primary,#fff)] hover:opacity-90 disabled:opacity-50"
                        [disabled]="logo.status === 'applying' || streaming()"
                        (click)="confirmStoreLogo(msg.id)"
                        data-testid="vex-design-store-logo-confirm"
                      >
                        <app-icon name="check" [size]="12" />
                        Confirmar
                      </button>
                      <button
                        type="button"
                        class="inline-flex items-center gap-1 rounded-lg border border-[var(--color-border)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-background)] disabled:opacity-50"
                        [disabled]="logo.status === 'applying'"
                        (click)="dismissStoreLogo(msg.id)"
                        data-testid="vex-design-store-logo-dismiss"
                      >
                        Descartar
                      </button>
                    }
                  </div>
                </div>
              }
            </div>
          }
        }
      </div>

      <!-- Sin saldo de IA: Vex se detiene, el editor manual sigue (QUI-1199 S9) -->
      @if (noBalance(); as message) {
        <app-vex-design-no-balance
          [message]="message"
          [canTopup]="canTopup()"
          [canRetry]="true"
          (upgrade)="upgradePlan()"
          (topup)="topupOpen.set(true)"
          (retry)="retryWithoutBalance()"
        />
      }

      <!-- Barra de error -->
      @if (errorMessage(); as error) {
        <div
          class="mx-3 mb-2 flex items-center justify-between gap-2 rounded-lg border border-[var(--color-error,#dc2626)] bg-[var(--color-background)] px-2.5 py-2 text-xs text-[var(--color-error,#dc2626)]"
          role="alert"
          data-testid="vex-design-error"
        >
          <span class="flex min-w-0 items-center gap-1.5">
            <app-icon name="alert-circle" [size]="14" />
            <span class="truncate">{{ error }}</span>
          </span>
          @if (lastPrompt()) {
            <button
              type="button"
              class="shrink-0 font-semibold underline"
              (click)="retryLast()"
              data-testid="vex-design-retry"
            >
              Reintentar
            </button>
          }
        </div>
      }

      @if (uploading()) {
        <div
          class="mx-3 mb-2 flex items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-background)] px-2.5 py-1.5 text-xs text-[var(--color-text-secondary)]"
          role="status"
          data-testid="vex-design-uploading"
        >
          <app-icon name="loader-2" [size]="13" [spin]="true" />
          Subiendo fotos…
        </div>
      }

      @if (voiceNotice(); as notice) {
        <div
          class="mx-3 mb-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-background)] px-2.5 py-1.5 text-xs text-[var(--color-text-secondary)]"
          role="status"
          data-testid="vex-design-voice-notice"
        >
          {{ notice }}
        </div>
      }

      <!-- Barra de estado de carga + botón Detener -->
      @if (streaming()) {
        <div
          class="mx-3 mb-2 flex items-center justify-between gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-background)] px-2.5 py-1.5 text-xs"
          data-testid="vex-design-loading"
        >
          <span class="flex min-w-0 items-center gap-2 text-[var(--color-text-secondary)]">
            <app-icon name="loader" [size]="13" [spin]="true" />
            <span class="truncate">{{ activeStepLabel() || 'Vex está diseñando…' }}</span>
          </span>
          <button
            type="button"
            class="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--color-border)] px-2 py-0.5 text-[11px] font-semibold text-[var(--color-text-primary)] hover:bg-[var(--color-surface)]"
            (click)="stop()"
            data-testid="vex-design-stop"
          >
            <app-icon name="square" [size]="11" />
            Detener
          </button>
        </div>
      }

      <!-- Entrada de mensaje -->
      <form
        class="border-t border-[var(--color-border)] p-2.5"
        (submit)="onSubmit($event)"
      >
        @if (photos().length) {
          <ul class="mb-2 flex flex-wrap gap-1.5" aria-label="Fotos adjuntas" data-testid="vex-design-photos">
            @for (photo of photoPreviews(); track photo.key) {
              <li
                class="flex items-center gap-1 rounded-lg border border-[var(--color-border)] bg-[var(--color-background)] py-0.5 pl-0.5 pr-1 text-[10px] text-[var(--color-text-primary)]"
                data-testid="vex-design-photo-chip"
              >
                <img [src]="photo.url" [alt]="photo.name" class="h-7 w-7 rounded object-cover" />
                <span class="max-w-[7rem] truncate">{{ photo.name }}</span>
                <button
                  type="button"
                  class="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]"
                  [attr.aria-label]="'Quitar foto ' + photo.name"
                  [disabled]="busy()"
                  (click)="removePhoto(photo.index)"
                  data-testid="vex-design-photo-remove"
                >
                  <app-icon name="x" [size]="11" />
                </button>
              </li>
            }
          </ul>
        }
        <input
          #photoInput
          type="file"
          accept="image/*"
          multiple
          class="sr-only"
          tabindex="-1"
          aria-hidden="true"
          (change)="onPhotosSelected($event)"
          data-testid="vex-design-photo-input"
        />
        <label class="sr-only" for="vex-design-input">Describe el cambio de diseño para Vex</label>
        <div class="flex items-end gap-2">
          @if (allowPhotos()) {
            <button
              type="button"
              class="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] disabled:opacity-40"
              aria-label="Adjuntar fotos"
              title="Adjuntar fotos (hasta 6, máx. 8 MB cada una)"
              [disabled]="busy() || photos().length >= maxPhotos"
              (click)="openPhotoPicker()"
              data-testid="vex-design-attach"
            >
              <app-icon name="paperclip" [size]="16" />
            </button>
          }
          <textarea
            #promptInput
            id="vex-design-input"
            rows="2"
            maxlength="2000"
            [attr.placeholder]="copy()?.placeholder ?? 'Ej: Pon la portada con la foto de la galería y fondo oscuro…'"
            class="min-h-[2.5rem] flex-1 resize-none rounded-lg border border-[var(--color-border)] bg-[var(--color-background)] px-2.5 py-1.5 text-xs text-[var(--color-text-primary)] placeholder:text-[var(--color-text-secondary)] focus:border-[var(--color-primary)] focus:outline-none"
            [value]="promptText()"
            [disabled]="composerLocked()"
            (input)="promptText.set($any($event.target).value)"
            (keydown)="onTextareaKeydown($event)"
            data-testid="vex-design-input"
          ></textarea>
          @if (voiceEnabled()) {
            <button
              type="button"
              class="inline-flex h-9 w-9 shrink-0 touch-none select-none items-center justify-center rounded-full transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)] disabled:opacity-40 [-webkit-touch-callout:none]"
              [class]="
                pipeline.recording()
                  ? 'bg-[var(--color-error,#dc2626)] text-white animate-pulse'
                  : 'text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]'
              "
              [disabled]="busy() || pipeline.state() === 'transcribing'"
              aria-label="Mantén presionado para dictar"
              title="Mantén presionado para dictar"
              [attr.aria-pressed]="pipeline.recording()"
              (contextmenu)="$event.preventDefault()"
              (selectstart)="$event.preventDefault()"
              (pointerdown)="voiceDown($event)"
              (pointerup)="voiceUp($event)"
              (pointercancel)="voiceCancel()"
              (keydown.space)="voiceDown($event)"
              (keyup.space)="voiceUp($event)"
              (keydown.enter)="voiceDown($event)"
              (keyup.enter)="voiceUp($event)"
              data-testid="vex-design-mic"
            >
              @if (pipeline.state() === 'transcribing') {
                <app-icon name="loader-2" [size]="16" [spin]="true" />
              } @else {
                <app-icon [name]="pipeline.recording() ? 'square' : 'mic'" [size]="16" />
              }
            </button>
          }
          <app-button
            type="submit"
            variant="ai"
            size="sm"
            [disabled]="composerLocked() || (!promptText().trim() && !photos().length)"
            [loading]="streaming()"
            aria-label="Enviar a Vex"
            data-testid="vex-design-send"
          >
            @if (!streaming()) {
              <app-icon name="send" [size]="14" slot="icon"></app-icon>
            }
          </app-button>
        </div>
      </form>
    </aside>

    @if (topupOpen()) {
      <app-ai-topup-modal [(isOpen)]="topupOpen" (purchased)="onTopupPurchased()" />
    }
  `,
})
export class VexDesignChatPanelComponent<T extends VexDesignDocument = AppPageDocument> {
  private readonly appsChatService = inject(VexDesignChatService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly appMedia = inject(AppMediaService);
  private readonly vexApi = inject(VexApiService);
  private readonly injector = inject(Injector);
  private readonly vexPresence = inject(VexPanelPresenceService);
  readonly pipeline = inject(VexiVoicePipelineService);
  protected readonly panelVoice = inject(PanelVoicePreferencesService);
  protected readonly panelVoiceTest = inject(PanelVoiceTestService);
  private readonly messageReadout = inject(PanelMessageReadoutService);
  private readonly router = inject(Router);

  /** Page kind for Apps; opaque for another transport (WhatsApp templates: `new` or the id). */
  readonly kind = input.required<DesignChatAppKind | (string & {})>();
  /** Backend of the chat. Default: the Apps design chat. */
  readonly transport = input<VexDesignChatTransport | null>(null);
  /** Copy overrides for hosts that are not an app page editor. */
  readonly copy = input<VexDesignChatCopy | null>(null);
  /** Photo attachments go to the Apps gallery; other hosts turn them off. */
  readonly allowPhotos = input<boolean>(true);
  readonly draft = input.required<T>();
  readonly open = input<boolean>(false);

  readonly close = output<void>();
  readonly applyDraft = output<VexDesignApplyEvent<T>>();
  readonly discardDraft = output<VexDesignDiscardEvent<T>>();

  private readonly promptInput = viewChild<ElementRef<HTMLTextAreaElement>>('promptInput');
  private readonly messagesContainer = viewChild<ElementRef<HTMLElement>>('messagesContainer');
  private readonly photoInput = viewChild<ElementRef<HTMLInputElement>>('photoInput');

  readonly messages = signal<VexDesignChatMessage[]>([]);
  readonly promptText = signal('');
  readonly streaming = signal(false);
  readonly activeStepLabel = signal<string | null>(null);
  readonly errorMessage = signal<string | null>(null);
  readonly liveStatus = signal('');
  readonly lastPrompt = signal<string | null>(null);
  readonly conversationId = signal<number | null>(null);

  // --- Fotos (S8) ---
  readonly maxPhotos = DESIGN_CHAT_MAX_PHOTOS;
  readonly photos = signal<File[]>([]);
  readonly uploading = signal(false);
  /** Vistas previas (URL de objeto) de las fotos pendientes; se rehacen en `setPhotos`. */
  readonly photoPreviews = signal<{ key: string; index: number; name: string; url: string }[]>([]);
  private previewUrls: string[] = [];

  /** El panel no admite otra acción mientras Vex responde o se suben fotos. */
  readonly busy = computed(() => this.streaming() || this.uploading());

  // --- Cupo de IA (QUI-1199 S9, D15) ---
  /** `ai_pool` of `GET store/subscriptions/usage`: the same pool every AI use spends. */
  readonly aiPool = signal<AiPoolStatusView | null>(null);
  /** Message of the «sin saldo» state; `null` while Vex can answer. */
  readonly noBalance = signal<string | null>(null);
  /** The «sin saldo» state came from reading the pool (not from a 429): a later reading can lift it. */
  private noBalanceFromPool = false;
  readonly topupOpen = signal(false);
  private poolRequest = 0;

  readonly aiBalance = computed(() => vexDesignAiBalance(this.aiPool()));

  /** A plan with AI can buy a top-up (same rule as the pool meter). */
  readonly canTopup = computed(() => vexDesignCanTopup(this.aiPool()));

  /** Without balance only the input to Vex stops; the editor keeps working. */
  readonly composerLocked = computed(() => this.busy() || this.noBalance() !== null);

  // --- Voz (S6) ---
  /** Mismo consentimiento que el Vex principal: sin capacidad de voz no hay micrófono. */
  readonly voiceEnabled = signal(false);
  readonly voiceSettingsOpen = signal(false);
  readonly voiceNotice = signal<string | null>(null);
  private voiceHeld = false;
  /** Este chat dictó o está dictando: sus errores de voz sí se muestran. */
  private voiceInUse = false;
  readonly loadingAudioMessageId = signal<string | null>(null);
  private readonly activeAudioMessage = signal<{ turnId: string; messageId: string } | null>(null);
  readonly speakingMessageId = computed<string | null>(() => {
    const activeTurn = this.pipeline.activeTurnId();
    const current = this.activeAudioMessage();
    if (!activeTurn || !current || current.turnId !== activeTurn) return null;
    return current.messageId;
  });
  private listenRequestId = 0;

  /** Documento previo a la primera modificación de esta conversación. */
  private readonly initialDocument = signal<VexDesignDocument | null>(null);
  private activeSub: Subscription | null = null;
  private messageSeq = 0;

  readonly suggestions = computed(
    () => this.copy()?.ideas ?? SUGGESTIONS[this.kind() as DesignChatAppKind] ?? SUGGESTIONS.product_page,
  );

  /** Active backend: the host's transport or the Apps service. */
  private get chatService(): VexDesignChatTransport {
    return this.transport() ?? this.appsChatService;
  }
  readonly hasAppliedChanges = computed(() =>
    this.messages().some((m) => m.proposal?.status === 'applied'),
  );
  /** Id del mensaje con la propuesta aplicada más reciente; solo esta puede revertir el borrador. */
  readonly latestAppliedMessageId = computed<string | null>(() => {
    const list = this.messages();
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].proposal?.status === 'applied') return list[i].id;
    }
    return null;
  });
  /** Id de la propuesta activa más reciente (pendiente o aplicada) para mantener sincronizada la pila de Redis. */
  private readonly latestActiveProposalMessageId = computed<string | null>(() => {
    const list = this.messages();
    for (let i = list.length - 1; i >= 0; i--) {
      const status = list[i].proposal?.status;
      if (status === 'pending' || status === 'applied') return list[i].id;
    }
    return null;
  });

  /**
   * Solo se puede aplicar la propuesta pendiente más reciente y mientras el
   * borrador siga igual que cuando se generó. Reaplicar una propuesta vieja (o
   * una ya descartada) reemplazaría el documento completo y borraría en
   * silencio cambios posteriores o ediciones manuales.
   */
  canApplyProposal(msg: VexDesignChatMessage): boolean {
    const proposal = msg.proposal;
    if (!proposal || proposal.status !== 'pending') return false;
    if (msg.id !== this.latestActiveProposalMessageId()) return false;
    const previous = proposal.previousDocument;
    if (!previous) return true;
    return (
      JSON.stringify(cloneDesignDocument(previous)) === JSON.stringify(cloneDesignDocument(this.draft()))
    );
  }

  /** The proposal the person can still apply: the latest pending one, on the same draft. */
  readonly pendingProposalMessage = computed<VexDesignChatMessage | null>(() => {
    const id = this.latestActiveProposalMessageId();
    const msg = id ? (this.messages().find((m) => m.id === id) ?? null) : null;
    return msg && this.canApplyProposal(msg) ? msg : null;
  });
  /** The pending proposal, changing only when its document does. */
  private readonly pendingPreviewProposal = computed(() => this.pendingProposalMessage()?.proposal ?? null, {
    equal: (a, b) => (a?.document ?? null) === (b?.document ?? null),
  });
  /**
   * The pending proposal travels to the editor to be seen in its preview (also
   * while Vex is building it); `null` once it can no longer be applied. Derived
   * from the signal instead of emitted from an effect; the
   * initial «nothing pending» is not an event.
   */
  readonly previewDraft = outputFromObservable<VexDesignPreviewEvent<T> | null>(
    toObservable(this.pendingPreviewProposal).pipe(
      filter((proposal, index) => index > 0 || proposal !== null),
      map((proposal) =>
        proposal
          ? {
              document: cloneDesignDocument(proposal.document) as T,
              summary: proposal.summary,
              touchedBlockId: proposal.touchedBlockId,
            }
          : null,
      ),
    ),
  );

  /** «Aplicar» from the host's preview bar: the same as the proposal's own button. */
  applyPendingProposal(): void {
    const msg = this.pendingProposalMessage();
    if (msg && !this.streaming()) this.applyProposal(msg.id);
  }

  /** «Descartar» from the host's preview bar. */
  discardPendingProposal(): void {
    const msg = this.pendingProposalMessage();
    if (msg && !this.streaming()) this.discardProposal(msg.id);
  }

  canDiscardProposal(msg: VexDesignChatMessage): boolean {
    const proposal = msg.proposal;
    if (!proposal || proposal.status === 'discarded') return false;
    if (proposal.status === 'pending') return true;
    return msg.id === this.latestAppliedMessageId();
  }

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.cancelActiveStream();
      this.voiceHeld = false;
      this.pipeline.cancelRecording();
      this.stopListening();
      this.revokePreviewUrls();
    });

    // Mismo consentimiento que el Vex principal. Se resuelve de forma diferida y
    // tolerante: sin el servicio de voz disponible el micrófono simplemente no aparece.
    try {
      void this.injector
        .get(VexiRealtimeService)
        .voiceConsentEnabled()
        .then((enabled) => this.voiceEnabled.set(enabled));
    } catch {
      this.voiceEnabled.set(false);
    }

    effect(() => {
      const err = this.pipeline.errorMessage();
      // Errores de otras superficies (Vex principal, Vexi) no se muestran aquí.
      if (err && untracked(() => this.voiceInUse)) this.voiceNotice.set(err);
    });

    // Al abrir el panel se lee el cupo de IA de la tienda.
    effect(() => {
      if (!this.open()) return;
      untracked(() => void this.refreshAiPool());
    });

    // Mientras el panel está abierto, el botón flotante de Vex se oculta.
    effect((onCleanup) => {
      if (!this.open()) return;
      onCleanup(this.vexPresence.register());
    });

    // Al abrir el panel, mueve el foco al campo de entrada sin bloquear el editor.
    effect(() => {
      if (!this.open()) return;
      queueMicrotask(() => {
        this.promptInput()?.nativeElement.focus();
      });
    });

    // Desplaza el historial al final cuando llegan mensajes nuevos.
    effect(() => {
      this.messages();
      queueMicrotask(() => {
        const container = this.messagesContainer()?.nativeElement;
        if (container) container.scrollTop = container.scrollHeight;
      });
    });
  }

  onEscape(event: Event): void {
    if (!this.open()) return;
    event.stopPropagation();
    this.close.emit();
  }

  onTextareaKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      this.sendPrompt(this.promptText());
    }
  }

  onSubmit(event: Event): void {
    event.preventDefault();
    this.sendPrompt(this.promptText());
  }

  retryLast(): void {
    const prompt = this.lastPrompt();
    if (prompt) this.sendPrompt(prompt);
  }

  /**
   * Envía un pedido a Vex reutilizando el handshake + SSE del editor. Si hay
   * fotos adjuntas se suben primero a la galería y sus ids viajan como
   * `media_ids`; si la subida falla no se envía nada y el borrador se conserva.
   */
  sendPrompt(rawText: string): void {
    if (this.busy()) return;
    const photos = this.photos();
    const typed = rawText.trim();
    const content = typed || (photos.length ? DESIGN_CHAT_DEFAULT_PHOTO_PROMPT : '');
    if (!content) return;

    this.voiceNotice.set(null);
    this.stopListening();

    if (!photos.length) {
      this.startTurn(content, [], []);
      return;
    }

    this.errorMessage.set(null);
    this.uploading.set(true);
    this.liveStatus.set('Subiendo fotos a la galería…');
    const kind = this.kind();
    this.activeSub = this.appMedia.upload(photos, kind === 'landing' ? null : (kind as PageAppKind)).subscribe({
      next: (items) => {
        const ids = items.map((item) => item.id);
        this.uploading.set(false);
        this.activeSub = null;
        this.setPhotos([]);
        this.startTurn(content, ids, photos.map((file) => file.name));
      },
      error: (err) => {
        this.uploading.set(false);
        this.activeSub = null;
        this.lastPrompt.set(null);
        this.errorMessage.set(
          parseApiError(err).userMessage || 'No se pudieron subir las fotos. Intenta de nuevo.',
        );
        this.liveStatus.set('No se pudieron subir las fotos.');
      },
    });
  }

  private startTurn(content: string, mediaIds: number[], photoNames: string[]): void {
    this.cancelActiveStream();
    this.errorMessage.set(null);
    this.lastPrompt.set(content);
    this.promptText.set('');
    this.streaming.set(true);
    this.activeStepLabel.set('Conectando con Vex…');
    this.liveStatus.set('Vex está preparando los cambios en el borrador.');

    const draftBeforeTurn = cloneDesignDocument(this.draft());
    if (!this.initialDocument()) {
      this.initialDocument.set(cloneDesignDocument(draftBeforeTurn));
    }

    const userMsgId = this.nextId('user');
    const assistantMsgId = this.nextId('assistant');

    this.messages.update((list) => [
      ...list,
      {
        id: userMsgId,
        role: 'user',
        content,
        ...(photoNames.length ? { attachments: photoNames } : {}),
      },
      { id: assistantMsgId, role: 'assistant', content: '', streaming: true },
    ]);

    const summaries: string[] = [];
    let latestDoc: VexDesignDocument | null = null;
    let latestTouchedBlock: string | null = null;

    this.activeSub = this.chatService
      .createStreamIntent(this.kind(), {
        content,
        draft: draftBeforeTurn,
        conversationId: this.conversationId(),
        ...(mediaIds.length ? { mediaIds } : {}),
      })
      .pipe(
        switchMap((intent) => {
          this.conversationId.set(intent.conversation_id);
          this.activeStepLabel.set('Vex está analizando tu borrador…');
          return this.chatService.streamDesign(this.kind(), intent.conversation_id, intent.stream_id);
        }),
      )
      .subscribe({
        next: (chunk: VexDesignStreamChunk) => {
          if (chunk.type === 'tool_call') {
            this.activeStepLabel.set(this.labelForTool(chunk.tool?.name));
            return;
          }
          if (chunk.type === 'design_draft' && chunk.document) {
            latestDoc = chunk.document;
            if (chunk.touched_block_id) latestTouchedBlock = chunk.touched_block_id;
            if (chunk.summary) summaries.push(chunk.summary);

            const proposal: VexDesignChangeProposal = {
              document: cloneDesignDocument(latestDoc),
              previousDocument: cloneDesignDocument(draftBeforeTurn),
              summary: summaries.join('; '),
              touchedBlockId: latestTouchedBlock,
              status: 'pending',
            };
            this.updateMessage(assistantMsgId, (msg) => ({ ...msg, proposal }));
            this.liveStatus.set(`Cambio listo para aplicar: ${proposal.summary}`);
            return;
          }
          if (chunk.type === 'design_store_logo_proposal' && chunk.proposal_id && chunk.media_id) {
            const storeLogo: VexDesignStoreLogoProposal = {
              proposalId: chunk.proposal_id,
              mediaId: chunk.media_id,
              summary: chunk.summary || 'Cambiar el logo de la tienda en línea',
              previewUrl: chunk.preview_url ?? null,
              status: 'pending',
            };
            this.updateMessage(assistantMsgId, (msg) => ({ ...msg, storeLogo }));
            this.liveStatus.set(`Confirma el cambio: ${storeLogo.summary}`);
            return;
          }
          if (chunk.type === 'text' && chunk.content) {
            this.updateMessage(assistantMsgId, (msg) => ({
              ...msg,
              content: msg.content + chunk.content!,
            }));
            return;
          }
          if (chunk.type === 'error') {
            const errText = chunk.error || 'Vex no pudo completar el cambio.';
            if (chunk.error_code === AI_POOL_EXHAUSTED_CODE) {
              this.finishWithoutBalance(assistantMsgId, errText);
              return;
            }
            this.finishWithError(assistantMsgId, errText);
            return;
          }
          if (chunk.type === 'done') {
            // The balance ran out in the middle of the turn: the engine
            // checks it on every call and the turn closes with this code
            // (the text before it is the generic failure notice).
            if (chunk.execution?.error_code === AI_POOL_EXHAUSTED_CODE) {
              this.updateMessage(assistantMsgId, (msg) => ({ ...msg, content: '' }));
              this.finishWithoutBalance(assistantMsgId, AI_POOL_MID_TURN_MESSAGE);
              return;
            }
            this.finalizeAssistantMessage(assistantMsgId, summaries);
          }
        },
        error: (err) => {
          const parsed = parseApiError(err);
          const message =
            parsed.userMessage ||
            (err instanceof Error ? err.message : null) ||
            'No se pudo comunicar con Vex.';
          if (parsed.errorCode === AI_POOL_EXHAUSTED_CODE) {
            this.finishWithoutBalance(assistantMsgId, message);
            return;
          }
          this.finishWithError(assistantMsgId, message);
        },
        complete: () => {
          if (this.streaming()) {
            this.finalizeAssistantMessage(assistantMsgId, summaries);
          }
        },
      });
  }

  /** Detiene el stream activo inmediatamente. */
  stop(): void {
    if (!this.streaming()) return;
    this.cancelActiveStream();
    this.streaming.set(false);
    this.activeStepLabel.set(null);
    this.messages.update((list) =>
      list.map((m) =>
        m.streaming
          ? {
              ...m,
              streaming: false,
              content: m.content || 'Generación detenida.',
            }
          : m,
      ),
    );
    this.liveStatus.set('Generación detenida.');
  }

  /** QUI-1091: el dueño confirma el logo de la tienda en línea; solo aquí se aplica. */
  confirmStoreLogo(messageId: string): void {
    const logo = this.messages().find((m) => m.id === messageId)?.storeLogo;
    const conversationId = this.conversationId();
    if (!logo || logo.status !== 'pending' || !conversationId) return;
    const setStatus = (status: VexDesignStoreLogoProposal['status']) =>
      this.updateMessage(messageId, (msg) => (msg.storeLogo ? { ...msg, storeLogo: { ...msg.storeLogo, status } } : msg));
    setStatus('applying');
    this.chatService.confirmStoreLogo?.(this.kind(), conversationId, logo.proposalId).subscribe({
      next: () => {
        setStatus('applied');
        this.liveStatus.set('Logo de la tienda en línea actualizado');
      },
      error: (err) => {
        setStatus('pending');
        this.errorMessage.set(parseApiError(err).userMessage || 'No se pudo cambiar el logo de la tienda.');
      },
    });
  }

  /** Descarta la propuesta de logo sin tocar la tienda. */
  dismissStoreLogo(messageId: string): void {
    this.updateMessage(messageId, (msg) =>
      msg.storeLogo?.status === 'pending' ? { ...msg, storeLogo: { ...msg.storeLogo, status: 'dismissed' } } : msg,
    );
  }

  /** Aplica la propuesta de un mensaje al borrador del editor y refresca la vista previa. */
  applyProposal(messageId: string): void {
    const msg = this.messages().find((m) => m.id === messageId);
    if (!msg?.proposal) return;
    const proposal = msg.proposal;
    const previousBeforeApply = cloneDesignDocument(this.draft());

    this.updateMessage(messageId, (current) => ({
      ...current,
      proposal: current.proposal
        ? {
            ...current.proposal,
            previousDocument: previousBeforeApply,
            status: 'applied',
          }
        : undefined,
    }));

    this.applyDraft.emit({
      document: cloneDesignDocument(proposal.document) as T,
      touchedBlockId: proposal.touchedBlockId,
      summary: proposal.summary,
    });
    this.liveStatus.set(`Cambio aplicado en la vista previa: ${proposal.summary}`);
  }

  /** Descarta una propuesta pendiente (sin tocar el borrador) o revierte la última propuesta aplicada. */
  discardProposal(messageId: string): void {
    const msg = this.messages().find((m) => m.id === messageId);
    if (!msg?.proposal) return;
    const proposal = msg.proposal;
    if (proposal.status === 'discarded') return;

    const convId = this.conversationId();

    // Una propuesta pendiente nunca se aplicó al borrador del editor:
    // solo se marca descartada y no emite `discardDraft`.
    if (proposal.status === 'pending') {
      const isTopActive = msg.id === this.latestActiveProposalMessageId();
      this.updateMessage(messageId, (current) => ({
        ...current,
        proposal: current.proposal ? { ...current.proposal, status: 'discarded' } : undefined,
      }));
      if (convId && isTopActive) {
        this.chatService
          .discardLast(this.kind(), convId)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            error: () => {
              // Si el servidor ya la reconcilió, prevalece el estado local.
            },
          });
      }
      this.liveStatus.set('Propuesta descartada. El borrador no cambió.');
      return;
    }

    // Una propuesta aplicada anterior a otra más reciente no puede revertirse
    // fuera de orden porque sobrescribiría cambios posteriores.
    if (msg.id !== this.latestAppliedMessageId()) {
      return;
    }

    const isTopActive = msg.id === this.latestActiveProposalMessageId();

    this.updateMessage(messageId, (current) => ({
      ...current,
      proposal: current.proposal ? { ...current.proposal, status: 'discarded' } : undefined,
    }));

    if (convId && isTopActive) {
      // Como todos los parches de un turno se agrupan en una sola entrada de
      // la pila del backend, una llamada descarta todo el turno.
      this.chatService
        .discardLast(this.kind(), convId)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          error: () => {
            // Si ya estaba descartado en servidor, prevalece la reversión local.
          },
        });
    }

    this.discardDraft.emit({
      document: cloneDesignDocument(proposal.previousDocument) as T,
      touchedBlockId: proposal.touchedBlockId,
    });
    this.liveStatus.set('Cambio descartado. Se restauró el borrador anterior.');
  }

  /** Revierte el borrador al documento previo al inicio de la conversación. */
  resetAll(): void {
    const initial = this.initialDocument();
    if (!initial) return;
    const convId = this.conversationId();

    this.messages.update((list) =>
      list.map((m) =>
        m.proposal ? { ...m, proposal: { ...m.proposal, status: 'discarded' } } : m,
      ),
    );

    if (convId) {
      this.chatService
        .resetConversation(this.kind(), convId)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          error: () => {
            // La reversión local al documento inicial siempre se respeta.
          },
        });
    }

    this.discardDraft.emit({
      document: cloneDesignDocument(initial) as T,
      touchedBlockId: null,
    });
    this.liveStatus.set('Se descartaron todos los cambios de la conversación.');
  }

  // --- Fotos ---

  openPhotoPicker(): void {
    this.photoInput()?.nativeElement.click();
  }

  onPhotosSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (!files.length) return;
    const { accepted, error } = mergeDesignChatPhotos(this.photos(), files);
    this.setPhotos(accepted);
    this.errorMessage.set(error);
  }

  removePhoto(index: number): void {
    this.setPhotos(this.photos().filter((_, i) => i !== index));
    this.errorMessage.set(null);
  }

  /** Actualiza las fotos pendientes y sus vistas previas, revocando las anteriores. */
  private setPhotos(files: File[]): void {
    this.revokePreviewUrls();
    this.photos.set(files);
    this.photoPreviews.set(
      files.map((file, index) => {
        const url = URL.createObjectURL(file);
        this.previewUrls.push(url);
        return { key: `${index}-${file.name}-${file.size}`, index, name: file.name, url };
      }),
    );
  }

  private revokePreviewUrls(): void {
    for (const url of this.previewUrls) URL.revokeObjectURL(url);
    this.previewUrls = [];
  }

  // --- Voz: dictado ---

  voiceDown(event: Event): void {
    event.preventDefault();
    if (
      (event as KeyboardEvent).repeat ||
      !this.voiceEnabled() ||
      this.busy() ||
      this.pipeline.state() === 'transcribing'
    )
      return;
    this.voiceNotice.set(null);
    this.voiceHeld = true;
    const pointer = event as PointerEvent;
    if (pointer.pointerId !== undefined) {
      (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(pointer.pointerId);
    }
    this.stopListening();
    this.voiceInUse = true;
    // Solo dictado: sin contexto de conversación el pipeline transcribe y
    // devuelve el texto; no enlaza confirmaciones de voz del Vex principal.
    void this.pipeline.startRecording().then((started) => {
      if (!this.voiceHeld && started) this.pipeline.cancelRecording();
      if (!started && !this.pipeline.errorMessage()) {
        this.voiceNotice.set('Mantén presionado el micrófono para dictar.');
      }
    });
  }

  voiceCancel(): void {
    this.voiceHeld = false;
    this.pipeline.cancelRecording();
  }

  voiceUp(event: Event): void {
    event.preventDefault();
    if (!this.voiceHeld) return;
    this.voiceHeld = false;
    void this.pipeline.stopRecording().then((text) => {
      if (text) this.sendPrompt(text);
    });
  }

  // --- Voz: leer en voz alta ---

  stopListening(): void {
    this.listenRequestId++;
    this.loadingAudioMessageId.set(null);
    this.activeAudioMessage.set(null);
    // El pipeline es global: solo se corta el audio que puso este chat.
    if (this.pipeline.activeTurnId()?.startsWith(DESIGN_TURN_PREFIX)) this.pipeline.interrupt();
  }

  /** «Escuchar» / «Detener»: solo un mensaje habla a la vez. */
  toggleListen(msg: VexDesignChatMessage): void {
    if (msg.role !== 'assistant' || msg.streaming) return;
    const text = msg.content.trim();
    if (!text) return;

    this.pipeline.primeAudio();

    if (this.speakingMessageId() === msg.id || this.loadingAudioMessageId() === msg.id) {
      this.stopListening();
      return;
    }

    this.stopListening();
    const requestId = this.listenRequestId;
    void this.messageReadout.readMessage({
      turnPrefix: DESIGN_TURN_PREFIX,
      messageId: msg.id,
      text,
      isCurrent: () => requestId === this.listenRequestId,
      synthesize: () => this.vexApi.synthesizeSpeech(text),
      onStartTurn: (turnId) => {
        this.activeAudioMessage.set({ turnId, messageId: msg.id });
      },
      onLoadingChange: (loading) => {
        this.loadingAudioMessageId.set(loading ? msg.id : null);
      },
      onNotice: (notice) => {
        this.voiceNotice.set(notice);
      },
      onError: (error) => {
        this.voiceNotice.set(
          parseApiError(error).userMessage || 'No se pudo reproducir el audio.',
        );
      },
    });
  }

  private finalizeAssistantMessage(messageId: string, summaries: string[]): void {
    this.streaming.set(false);
    this.activeStepLabel.set(null);
    this.activeSub = null;
    // The turn spent from the pool: the header shows the new reading.
    void this.refreshAiPool();
    this.updateMessage(messageId, (msg) => ({
      ...msg,
      streaming: false,
      content:
        msg.content.trim() ||
        (summaries.length > 0
          ? `Listo, preparé el cambio: ${summaries.join('; ')}.`
          : 'Listo.'),
    }));
    if (summaries.length > 0) {
      this.liveStatus.set(`Vex terminó. Puedes aplicar o descartar: ${summaries.join('; ')}.`);
    } else {
      this.liveStatus.set('Vex terminó de responder.');
    }
  }

  private finishWithError(messageId: string, message: string): void {
    this.cancelActiveStream();
    this.streaming.set(false);
    this.activeStepLabel.set(null);
    this.errorMessage.set(message);
    this.updateMessage(messageId, (msg) => ({
      ...msg,
      streaming: false,
      error: true,
      content: msg.content || message,
    }));
    this.liveStatus.set(`Error: ${message}`);
  }

  /**
   * The AI pool is exhausted (429 `AI_POOL_001`): the turn ends without
   * changes, the panel shows the «sin saldo» state with «Mejorar plan» and
   * «Recargar tokens», and the editor stays usable.
   */
  private finishWithoutBalance(messageId: string, message: string): void {
    this.cancelActiveStream();
    this.streaming.set(false);
    this.activeStepLabel.set(null);
    this.errorMessage.set(null);
    this.noBalance.set(message);
    this.noBalanceFromPool = false;
    this.updateMessage(messageId, (msg) => ({
      ...msg,
      streaming: false,
      // A proposal already waiting in this turn must not sit next to «no hice cambios».
      content:
        msg.proposal?.status === 'pending'
          ? AI_POOL_PROPOSAL_READY_MESSAGE
          : msg.content || 'No hice cambios: tu tienda no tiene cupo de IA disponible ahora.',
    }));
    this.liveStatus.set(`Sin cupo de IA: ${message}`);
    void this.refreshAiPool();
  }

  /** Reads the store's AI pool; a paused pool without top-up is the «sin saldo» state. */
  async refreshAiPool(): Promise<void> {
    const request = ++this.poolRequest;
    let access: SubscriptionAccessService;
    try {
      access = this.injector.get(SubscriptionAccessService);
    } catch {
      // Without the subscription service (embedded tests) the panel just has no meter.
      return;
    }
    const report = await access.getAiUsageReport();
    if (request !== this.poolRequest) return;
    const pool = report.ai_pool ?? null;
    this.aiPool.set(pool);
    // A pause read from the pool sets the state; a later reading with the level back lifts it.
    // A 429 from the backend wins over a reading that may lag: only «Recargar» or «Reintentar» lift that one.
    if (pool?.level === 'paused' && pool.source !== 'topup') {
      this.noBalance.set(pool.paused_message || 'Tu tienda alcanzó el tope de IA de su plan.');
      this.noBalanceFromPool = true;
    } else if (this.noBalanceFromPool) {
      this.noBalanceFromPool = false;
      this.noBalance.set(null);
    }
  }

  /**
   * «Reintentar» after a pause: sends the last request again (the state returns if it is still
   * exhausted). With nothing to resend (the pause was there on opening) it reads the pool again.
   */
  retryWithoutBalance(): void {
    this.noBalance.set(null);
    this.noBalanceFromPool = false;
    if (this.lastPrompt()) this.retryLast();
    else void this.refreshAiPool();
  }

  /** «Mejorar plan»: the plan catalog, like every other AI paywall. */
  upgradePlan(): void {
    void this.router.navigateByUrl(`${PLAN_CATALOG_ROUTE}?from=vex_editor`);
  }

  /** A top-up was credited: Vex can answer again. */
  onTopupPurchased(): void {
    this.noBalance.set(null);
    this.liveStatus.set('Recarga lista. Ya puedes volver a pedirle cambios a Vex.');
    void this.refreshAiPool();
  }

  private updateMessage(
    id: string,
    updater: (msg: VexDesignChatMessage) => VexDesignChatMessage,
  ): void {
    this.messages.update((list) => list.map((m) => (m.id === id ? updater(m) : m)));
  }

  private cancelActiveStream(): void {
    this.activeSub?.unsubscribe();
    this.activeSub = null;
  }

  private nextId(prefix: string): string {
    this.messageSeq += 1;
    return `${prefix}-${this.messageSeq}`;
  }

  private labelForTool(name?: string): string {
    const custom = name ? this.copy()?.toolLabels?.[name] : undefined;
    if (custom) return custom;
    switch (name) {
      case 'vex_design_read':
        return 'Leyendo el borrador actual…';
      case 'vex_design_patch':
        return 'Aplicando cambio en el borrador…';
      case 'vex_design_discard':
        return 'Deshaciendo el último cambio…';
      case 'vex_design_propose_store_logo':
        return 'Preparando el cambio de logo de la tienda…';
      default:
        return 'Vex está trabajando…';
    }
  }
}
