import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom, map } from 'rxjs';
import { environment } from '../../../environments/environment';
import { ToastService } from '../../shared/components/toast/toast.service';
import { VexPreferencesService } from './vex-preferences.service';

export type VexTurnStatus =
  | 'running'
  | 'done'
  | 'needs_approval'
  | 'failed'
  | 'stopped'
  | 'interrupted';

/** A Vex turn still working, or ended while the person was elsewhere. */
export interface VexTurnActivity {
  conversation_id: number;
  title: string | null;
  stream_id: string;
  status: VexTurnStatus;
  /** With `needs_approval`: a card to approve or a question to answer. */
  needs?: 'approval' | 'answer';
  /** While it works, when the task has known steps. */
  progress?: { step: number; total: number };
}

/** How the floating Vex looks: what matters most among the chats going on. */
export type VexMood = 'working' | 'ready' | 'needs' | 'failed';

/** Who goes first, for the figure and for where a tap leads. */
const MOODS: readonly VexMood[] = ['needs', 'failed', 'ready', 'working'];
const MOOD_OF: Record<VexTurnStatus, VexMood> = {
  running: 'working',
  done: 'ready',
  needs_approval: 'needs',
  failed: 'failed',
  interrupted: 'failed',
  stopped: 'failed',
};
/** Chats left with the voice on, in this tab: they survive a reload. */
const LEFT_IN_VOICE_KEY = 'vendix:vex-left-in-voice';

const VEX_ROUTE = '/admin/vex';
const vexChatRoute = (conversation_id: number) =>
  `${VEX_ROUTE}/c/${conversation_id}`;

const POLL_MS = 5_000;
/** A turn just sent takes a moment to appear on the server. */
const EXPECT_MS = 20_000;
const NOTICE_MS = 8_000;

const NOTICES: Partial<
  Record<VexTurnStatus, { title: string; variant: 'success' | 'warning' }>
> = {
  done: { title: 'Vex terminó', variant: 'success' },
  needs_approval: { title: 'Vex necesita tu aprobación', variant: 'warning' },
  failed: { title: 'Vex no pudo terminar', variant: 'warning' },
  interrupted: { title: 'Vex se interrumpió', variant: 'warning' },
};
const ANSWER_NOTICE = {
  title: 'Vex necesita tu respuesta',
  variant: 'warning',
} as const;

function readLeftInVoice(): Set<number> {
  try {
    const saved: unknown = JSON.parse(
      sessionStorage.getItem(LEFT_IN_VOICE_KEY) ?? '[]',
    );
    return new Set(
      Array.isArray(saved) ? saved.filter((id) => Number.isInteger(id)) : [],
    );
  } catch {
    return new Set();
  }
}

/**
 * What Vex does while the person is outside its window: feeds the discreet
 * mark on the header button, the floating Vex and the notice when it ends. Asks
 * the server only while something works (or on returning to the tab), and while
 * hidden only if the end of that work will be said aloud.
 */
@Injectable({ providedIn: 'root' })
export class VexTurnActivityService {
  private readonly http = inject(HttpClient);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly preferences = inject(VexPreferencesService).preferences;
  private readonly base = `${environment.apiUrl}/store/ai-chat`;

  private readonly _turns = signal<VexTurnActivity[]>([]);
  private readonly _open_id = signal<number | null>(null);
  /** Turns to announce when they end: seen working, or left by this page. */
  private readonly awaited = new Map<number, number>();
  private readonly left_in_voice = readLeftInVoice();
  /** Outcomes still to be said aloud: conversation and the turn that ended. */
  private readonly _unsaid = signal<ReadonlyMap<number, string>>(new Map());
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Who needs it now: the header of the panel, the Vex window. */
  private users = 0;
  private generation = 0;

  private readonly elsewhere = computed(() =>
    this._turns().filter((turn) => turn.conversation_id !== this._open_id()),
  );
  readonly attention = computed(() =>
    this.elsewhere().some((turn) => turn.status !== 'running'),
  );
  readonly working = computed(() =>
    this.elsewhere().some((turn) => turn.status === 'running'),
  );
  readonly label = computed(() =>
    this.attention()
      ? this.lead()?.status === 'needs_approval'
        ? this.lead()?.needs === 'answer'
          ? ANSWER_NOTICE.title
          : 'Vex necesita tu aprobación'
        : 'Vex tiene una respuesta para ti'
      : this.working()
        ? 'Vex está trabajando'
        : null,
  );

  /**
   * The chat that matters most: one waiting for the person, then one that
   * could not finish, then a finished one, then the one still working.
   */
  readonly lead = computed<VexTurnActivity | null>(() => {
    const turns = this.elsewhere();
    for (const mood of MOODS) {
      const turn = turns.find((item) => MOOD_OF[item.status] === mood);
      if (turn) return turn;
    }
    return null;
  });
  readonly mood = computed<VexMood | null>(() => {
    const lead = this.lead();
    return lead ? MOOD_OF[lead.status] : null;
  });
  /** How many chats are in each state. */
  readonly tally = computed<Record<VexMood, number>>(() => {
    const tally = { working: 0, ready: 0, needs: 0, failed: 0 };
    for (const turn of this.elsewhere()) tally[MOOD_OF[turn.status]]++;
    return tally;
  });

  /** Where the Vex buttons lead: the chat that matters most, or Vex itself. */
  readonly target = computed(() => {
    const turn = this.lead();
    return turn ? vexChatRoute(turn.conversation_id) : VEX_ROUTE;
  });

  /** Ended turns this tab has to say aloud, by the person's choice. */
  readonly unsaid = computed(() =>
    this.elsewhere().filter(
      (turn) =>
        turn.status !== 'running' &&
        this._unsaid().get(turn.conversation_id) === turn.stream_id,
    ),
  );

  private readonly onVisible = () => {
    if (document.visibilityState === 'visible') void this.refresh();
  };

  /**
   * Called by the header while the Vex button is available and by the Vex
   * window, which lives outside that layout. Each `start` needs its `stop`.
   */
  start(): void {
    if (++this.users > 1) return;
    document.addEventListener('visibilitychange', this.onVisible);
    void this.refresh();
  }

  stop(): void {
    if (this.users === 0 || --this.users > 0) return;
    this.generation++;
    document.removeEventListener('visibilitychange', this.onVisible);
    this.clearTimer();
    // `awaited` stays: going from Vex to the panel stops one user before the
    // other starts, and a turn just sent must still be followed.
    this._turns.set([]);
  }

  /** The conversation on screen speaks for itself: no mark, no notice. */
  setOpen(conversation_id: number | null): void {
    this._open_id.set(conversation_id);
    if (conversation_id === null) return;
    this.said(conversation_id);
    this.leaveInVoice(conversation_id, false);
  }

  /** The person left a turn working: follow it from outside. */
  watch(conversation_id: number, in_voice = false): void {
    this.leaveInVoice(conversation_id, in_voice);
    this.awaited.set(conversation_id, Date.now() + EXPECT_MS);
    void this.refresh();
  }

  statusOf(conversation_id: number): VexTurnStatus | null {
    return (
      this._turns().find((turn) => turn.conversation_id === conversation_id)
        ?.status ?? null
    );
  }

  /** True while the end of that very turn still waits for the person. */
  isWaiting(turn: VexTurnActivity): boolean {
    return this.elsewhere().some(
      (item) =>
        item.conversation_id === turn.conversation_id &&
        item.stream_id === turn.stream_id &&
        item.status !== 'running',
    );
  }

  /** Its outcome was said, or nobody has to hear it anymore. */
  said(conversation_id: number): void {
    if (!this._unsaid().has(conversation_id)) return;
    this._unsaid.update((unsaid) => {
      const next = new Map(unsaid);
      next.delete(conversation_id);
      return next;
    });
  }

  /** «Detener». Resolves when the server confirms, or rejects if it did not get there. */
  stopTurn(conversation_id: number, stream_id?: string): Promise<void> {
    this.awaited.delete(conversation_id);
    return firstValueFrom(
      this.http
        .post(
          `${this.base}/conversations/${conversation_id}/turn/stop`,
          stream_id ? { stream_id } : {},
        )
        .pipe(map(() => this.drop(conversation_id))),
    );
  }

  /** The person saw how it ended. Best effort: worst case the mark stays. */
  markSeen(conversation_id: number, stream_id?: string | null): void {
    this.awaited.delete(conversation_id);
    // A list asked before this would bring the mark back.
    this.generation++;
    this.clearTimer();
    this.drop(conversation_id);
    void firstValueFrom(
      this.http.post(
        `${this.base}/conversations/${conversation_id}/turn/seen`,
        stream_id ? { stream_id } : {},
      ),
    )
      .catch(() => undefined)
      .then(() => this.refresh());
  }

  async refresh(): Promise<void> {
    if (this.users === 0) return;
    this.clearTimer();
    const generation = ++this.generation;
    let failed = false;
    try {
      const res = await firstValueFrom(
        this.http.get<{ data: VexTurnActivity[] }>(`${this.base}/turns`),
      );
      if (generation !== this.generation) return;
      this.apply(res.data ?? []);
    } catch {
      if (generation !== this.generation) return;
      failed = true;
    }
    const now = Date.now();
    for (const [id, until] of this.awaited)
      if (until < now && this.statusOf(id) !== 'running')
        this.awaited.delete(id);
    const pending =
      this.awaited.size > 0 ||
      this._turns().some((turn) => turn.status === 'running');
    if (pending && (document.visibilityState === 'visible' || this.willSpeak()))
      this.timer = setTimeout(
        () => void this.refresh(),
        failed ? POLL_MS * 3 : POLL_MS,
      );
  }

  private apply(turns: VexTurnActivity[]): void {
    for (const turn of turns) {
      const id = turn.conversation_id;
      if (turn.status === 'running') {
        this.awaited.set(id, Date.now() + EXPECT_MS);
        continue;
      }
      const awaited = this.awaited.delete(id);
      if (id === this._open_id()) continue;
      const speaks = this.speaks(id, awaited);
      this.leaveInVoice(id, false);
      if (speaks)
        this._unsaid.update((all) => new Map(all).set(id, turn.stream_id));
      if (awaited) this.announce(turn);
    }
    this._turns.set(turns);
  }

  /** An outcome from before, that nobody here was waiting for, stays silent. */
  private speaks(conversation_id: number, awaited: boolean): boolean {
    const notice = this.preferences().voice_notice;
    return notice === 'always'
      ? awaited || this.left_in_voice.has(conversation_id)
      : notice === 'voice_mode' && this.left_in_voice.has(conversation_id);
  }

  private willSpeak(): boolean {
    const notice = this.preferences().voice_notice;
    return (
      notice === 'always' ||
      (notice === 'voice_mode' && this.left_in_voice.size > 0)
    );
  }

  private leaveInVoice(conversation_id: number, in_voice: boolean): void {
    if (in_voice === this.left_in_voice.has(conversation_id)) return;
    if (in_voice) this.left_in_voice.add(conversation_id);
    else this.left_in_voice.delete(conversation_id);
    try {
      sessionStorage.setItem(
        LEFT_IN_VOICE_KEY,
        JSON.stringify([...this.left_in_voice]),
      );
    } catch {
      // Storage bloqueado: la marca solo dura hasta recargar.
    }
  }

  private announce(turn: VexTurnActivity): void {
    const notice =
      turn.needs === 'answer' ? ANSWER_NOTICE : NOTICES[turn.status];
    if (!notice) return;
    this.toast.show({
      ...notice,
      description: turn.title?.trim() || undefined,
      duration: NOTICE_MS,
      action: {
        label: 'Ver',
        onClick: () =>
          void this.router.navigateByUrl(vexChatRoute(turn.conversation_id)),
      },
    });
  }

  private drop(conversation_id: number): void {
    this._turns.update((turns) =>
      turns.filter((turn) => turn.conversation_id !== conversation_id),
    );
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
