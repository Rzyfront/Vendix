import { HttpClient } from '@angular/common/http';
import {
  Injectable,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom, map } from 'rxjs';

import { environment } from '../../../environments/environment';
import { UnsavedWorkService } from '../app-update/unsaved-work.service';
import { ToastService } from '../../shared/components/toast/toast.service';
import { BrowserSpeechService } from './browser-speech.service';
import { NotificationSoundPlayerService } from './notification-sound-player.service';
import {
  PanelMessageReadoutService,
  PanelSpeechSegment,
  PanelSpeechSynthesisResult,
} from './panel-message-readout.service';
import { VexPreferencesService } from './vex-preferences.service';
import {
  VexTurnActivity,
  VexTurnActivityService,
} from './vex-turn-activity.service';
import { VexiVoicePipelineService } from './vexi-voice-pipeline.service';

/** Cada cuánto vuelve a mirar si ya puede hablar. */
const QUIET_CHECK_MS = 1_000;
/** Mientras habla: cada cuánto mira si empezó una venta o un cobro. */
const SALE_CHECK_MS = 250;
/** Donde se está vendiendo o atendiendo: ahí Vex no habla. */
const BUSY_ROUTES = /^\/admin\/(pos|restaurant-ops\/(kds|tables))(\/|\?|#|$)/;

/** Un resumen que esta pestaña ganó y todavía no ha sonado. */
interface Announcement {
  turn: VexTurnActivity;
  text: string;
  segments?: PanelSpeechSegment[];
}

/**
 * QUI-1446 · Dice en voz alta, en una o dos frases, cómo terminó lo que Vex
 * hacía mientras la persona estaba en otra pantalla. Espera a que haya silencio
 * y a que no haya una venta o una ventana abierta. El servidor entrega cada
 * resumen una sola vez, así que suena en una sola pestaña.
 */
@Injectable({ providedIn: 'root' })
export class VexVoiceAnnouncerService {
  private readonly http = inject(HttpClient);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly activity = inject(VexTurnActivityService);
  private readonly preferences = inject(VexPreferencesService).preferences;
  private readonly readout = inject(PanelMessageReadoutService);
  private readonly pipeline = inject(VexiVoicePipelineService);
  private readonly speech = inject(BrowserSpeechService);
  private readonly sounds = inject(NotificationSoundPlayerService);
  private readonly work = inject(UnsavedWorkService);

  /** Cuántos muñequitos a la vista: sin ninguno, Vex no habla. */
  private readonly hosts = signal(0);
  /** Turno del reproductor que es de aquí y no de un chat. */
  private readonly playback_id = signal<string | null>(null);
  private readonly current = signal<Announcement | null>(null);
  /** El navegador pide un toque antes de sonar por este turno. */
  private readonly untouched = signal<VexTurnActivity | null>(null);

  private held: Announcement | null = null;
  /** La persona tocó «Toca para escuchar»: si ya no hay nada, se le dice. */
  private asked = false;
  private running = false;
  /** Cambia al callar: lo que venía en camino ya no suena. */
  private mutes = 0;

  readonly speaking = computed(() => {
    const id = this.playback_id();
    return id !== null && this.pipeline.activeTurnId() === id;
  });

  /** «Toca para escuchar»: el navegador no deja sonar sin un toque. */
  readonly blocked = computed(() => {
    const id = this.playback_id();
    const refused =
      id !== null && this.pipeline.blockedTurnId() === id
        ? this.current()?.turn
        : null;
    const turn = this.untouched() ?? refused;
    return !!turn && this.activity.isWaiting(turn);
  });

  constructor() {
    effect(() => {
      if (!this.hosts() || this.blocked() || !this.activity.unsaid().length)
        return;
      untracked(() => void this.run());
    });
    effect((onCleanup) => {
      if (!this.speaking()) return;
      const timer = setInterval(() => this.yieldToSale(), SALE_CHECK_MS);
      onCleanup(() => clearInterval(timer));
    });
  }

  /**
   * El muñequito está a la vista. Devuelve cómo avisar que ya no, y si fue
   * porque se abrió Vex: solo entonces lo que decía deja de hacer falta.
   */
  attach(): (vexOpened?: boolean) => void {
    this.hosts.update((count) => count + 1);
    if (this.held) void this.run();
    let released = false;
    return (vexOpened = false) => {
      if (released) return;
      released = true;
      this.hosts.update((count) => count - 1);
      if (this.hosts() || !this.speaking()) return;
      if (!vexOpened) this.held = this.current();
      this.pipeline.interrupt();
    };
  }

  /** «Callar». */
  mute(): void {
    this.mutes++;
    if (this.speaking()) this.pipeline.interrupt();
    this.held = null;
    this.untouched.set(null);
    this.playback_id.set(null);
    for (const turn of this.activity.unsaid())
      this.activity.said(turn.conversation_id);
  }

  /** «Toca para escuchar». Se llama dentro del toque: eso abre el sonido. */
  listen(): void {
    if (!this.blocked()) return;
    this.pipeline.primeAudio();
    this.asked = true;
    if (!this.untouched()) this.held = this.current();
    this.untouched.set(null);
    this.playback_id.set(null);
    void this.run();
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    if (!this.blocked()) this.untouched.set(null);
    try {
      while (this.hosts() && !this.blocked()) {
        const turn = this.held?.turn ?? this.activity.unsaid()[0];
        if (!turn) return;
        if (
          !this.activity.isWaiting(turn) ||
          this.preferences().voice_notice === 'never'
        ) {
          this.held = null;
          this.activity.said(turn.conversation_id);
        } else if (this.busy()) {
          await new Promise((resolve) => setTimeout(resolve, QUIET_CHECK_MS));
        } else if (this.speech.needsUserGesture()) {
          this.untouched.set(turn);
        } else if (this.held) {
          const next = this.held;
          this.held = null;
          await this.speak(next);
        } else {
          await this.claim(turn);
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** Pide el resumen: solo la primera pestaña que lo pide lo recibe. */
  private async claim(turn: VexTurnActivity): Promise<void> {
    const mutes = this.mutes;
    const asked = this.asked;
    this.asked = false;
    this.activity.said(turn.conversation_id);
    try {
      const { data } = await firstValueFrom(
        this.http.post<{ data: { text: string | null } }>(
          `${environment.apiUrl}/store/ai-chat/conversations/${turn.conversation_id}/turn/voice`,
          {
            stream_id: turn.stream_id,
            discreet: this.preferences().voice_discreet,
          },
        ),
      );
      if (data?.text) {
        if (mutes === this.mutes) this.held = { turn, text: data.text };
      } else if (asked) this.toast.info('Ese aviso ya sonó en otra pestaña.');
    } catch {
      // Sin voz queda el aviso escrito, que no depende de esto.
    }
  }

  private async speak(item: Announcement): Promise<void> {
    const mutes = this.mutes;
    let started = false;
    let postponed = false;
    let segments = item.segments;
    this.current.set(item);
    await this.readout.readMessage({
      turnPrefix: 'vex-notice:',
      messageId: item.turn.stream_id,
      text: item.text,
      cachedSegments: segments,
      isCurrent: () => {
        if (started) return true;
        if (mutes !== this.mutes || !this.activity.isWaiting(item.turn))
          return false;
        // Mientras llegaba el audio empezó otra cosa: suena después.
        if (!this.hosts() || this.busy()) postponed = true;
        return !postponed;
      },
      synthesize: () =>
        this.http
          .post<{ data: PanelSpeechSynthesisResult }>(
            `${environment.apiUrl}/store/vex/speech`,
            { text: item.text },
          )
          .pipe(
            map(({ data }) => {
              if (data.complete && data.segments.length)
                segments = data.segments;
              return data;
            }),
          ),
      onStartTurn: (id) => {
        started = true;
        // Con el audio ya listo: si hay que repetirlo, no se vuelve a generar.
        this.current.set({ ...item, segments });
        this.playback_id.set(id);
      },
    });
    if (started) return;
    if (postponed) this.held = { ...item, segments };
    else if (mutes === this.mutes && this.activity.isWaiting(item.turn))
      this.toast.warning(
        'No se pudo leer el resumen en voz alta. El resultado está en la conversación.',
      );
  }

  /** Empezó una venta o un cobro mientras hablaba: calla y lo dice después. */
  private yieldToSale(): void {
    if (!this.speaking() || !this.selling()) return;
    this.held = this.current();
    this.pipeline.interrupt();
    void this.run();
  }

  /** La persona vende, atiende o tiene una ventana abierta. */
  private selling(): boolean {
    return (
      BUSY_ROUTES.test(this.router.url) || this.work.openDialogs().length > 0
    );
  }

  private busy(): boolean {
    const state = this.pipeline.state();
    return (
      (state !== 'idle' && state !== 'error') ||
      this.pipeline.activeTurnId() !== null ||
      this.speech.isSpeaking() ||
      this.sounds.isPlaying() ||
      this.selling() ||
      Array.from(
        document.querySelectorAll<HTMLMediaElement>('audio, video'),
      ).some((media) => !media.paused && !media.ended && !media.muted)
    );
  }
}
