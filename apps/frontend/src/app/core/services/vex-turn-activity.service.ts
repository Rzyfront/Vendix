import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom, map } from 'rxjs';
import { environment } from '../../../environments/environment';
import { ToastService } from '../../shared/components/toast/toast.service';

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
}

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

/**
 * What Vex does while the person is outside its window: feeds the discreet
 * mark on the header button and the notice when it ends. Asks the server only
 * while something works (or on returning to the tab), never while hidden.
 */
@Injectable({ providedIn: 'root' })
export class VexTurnActivityService {
  private readonly http = inject(HttpClient);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly base = `${environment.apiUrl}/store/ai-chat`;

  private readonly _turns = signal<VexTurnActivity[]>([]);
  private readonly _open_id = signal<number | null>(null);
  /** Turns to announce when they end: seen working, or left by this page. */
  private readonly awaited = new Map<number, number>();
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
      ? this.elsewhere().some((turn) => turn.status === 'needs_approval')
        ? 'Vex necesita tu aprobación'
        : 'Vex tiene una respuesta para ti'
      : this.working()
        ? 'Vex está trabajando'
        : null,
  );

  /**
   * Where the Vex buttons lead: the chat waiting for the person (an approval
   * first, then an outcome, then the one still working), or Vex itself.
   */
  readonly target = computed(() => {
    const turns = this.elsewhere();
    const turn =
      turns.find((item) => item.status === 'needs_approval') ??
      turns.find((item) => item.status !== 'running') ??
      turns[0];
    return turn ? vexChatRoute(turn.conversation_id) : VEX_ROUTE;
  });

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
  }

  /** The person left a turn working: follow it from outside. */
  watch(conversation_id: number): void {
    this.awaited.set(conversation_id, Date.now() + EXPECT_MS);
    void this.refresh();
  }

  statusOf(conversation_id: number): VexTurnStatus | null {
    return (
      this._turns().find((turn) => turn.conversation_id === conversation_id)
        ?.status ?? null
    );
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
    if (pending && document.visibilityState === 'visible')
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
      if (!this.awaited.delete(id) || id === this._open_id()) continue;
      this.announce(turn);
    }
    this._turns.set(turns);
  }

  private announce(turn: VexTurnActivity): void {
    const notice = NOTICES[turn.status];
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
