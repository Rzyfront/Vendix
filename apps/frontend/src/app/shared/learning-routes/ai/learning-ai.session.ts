import { HttpErrorResponse } from '@angular/common/http';
import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { Subscription, firstValueFrom } from 'rxjs';
import { parseApiError } from '../../../core/utils/parse-api-error';
import { LearningEditorContext } from '../learning-editor-ai';
import {
  LEARNING_LIMITS,
  learningScriptText,
  type LearningMediaJob,
  type LearningMediaRequest,
} from '../learning-routes.contract';
import { LearningAiService, LearningProposalError } from './learning-ai.service';
import { isStale, mergeProposal, refineProposal, type OpenProposal } from './learning-proposal';

export type ProposalState = 'open' | 'applied' | 'discarded' | 'replaced';

export interface AiTurn {
  id: number;
  role: 'user' | 'assistant';
  text: string;
  /** Vex no pudo: el texto dice por qué. */
  failed?: boolean;
  offer?: OpenProposal;
  state?: ProposalState;
}

export type MediaKind = LearningMediaJob['kind'];

const POLL_MS = 2_500;
const SLOW_POLL_MS = 10_000;
const HISTORY = 20;
const NO_ANSWER = 'Vex no respondió. Intenta de nuevo en un momento.';
const NOT_SAVED = 'No pudimos guardar la ruta. Guárdala y vuelve a intentar.';

const pieceOf = (item: { slide_key: string; kind: MediaKind }) => `${item.slide_key}|${item.kind}`;

/**
 * Lo que Vex y la persona llevan en una ruta. Vive lo mismo que el editor: el panel y
 * los botones se montan y desmontan al cambiar de pestaña sin perder nada.
 */
export class LearningAiSession {
  readonly turns = signal<readonly AiTurn[]>([]);
  readonly busy = signal(false);
  /** Lo último que se pidió, para volver a intentarlo si falló. */
  readonly lastAsk = signal<{ text: string; slideKey: string | null } | null>(null);
  readonly notice = signal('');
  /** Voces e imágenes por pedir que no salieron porque la ruta no se guardó. */
  readonly unsent = signal<readonly LearningMediaRequest[]>([]);

  private readonly jobs = signal<readonly LearningMediaJob[]>([]);
  private readonly sending = signal<ReadonlySet<string>>(new Set());
  private readonly hidden = signal<ReadonlySet<string>>(new Set());
  private readonly seen = signal<ReadonlySet<string>>(new Set());

  /** La propuesta que se puede aplicar: solo la última. */
  readonly open = computed(() => this.turns().find((turn) => turn.state === 'open') ?? null);
  readonly stale = computed(() => {
    const offer = this.open()?.offer;
    const draft = this.ctx.draft();
    return !!offer && !!draft && isStale(offer, draft);
  });
  /** Avance que vale la pena mostrar: lo pedido aquí, lo que sigue y lo que falló. */
  readonly pieces = computed(() => {
    const alive = new Set(this.ctx.draft()?.slides.map((slide) => slide.key));
    return this.jobs().filter(
      (job) =>
        alive.has(job.slide_key) &&
        !this.hidden().has(pieceOf(job)) &&
        (job.status !== 'ready' || this.seen().has(pieceOf(job))),
    );
  });
  readonly pending = computed(() => this.jobs().some((job) => job.status === 'pending'));

  private routeId: number | null = null;
  private nextId = 1;
  private users = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private asking: Subscription | null = null;

  constructor(
    private readonly ctx: LearningEditorContext,
    private readonly api: LearningAiService,
  ) {}

  /** Mientras no haya ninguna pieza montada no se consulta nada. */
  attach(): () => void {
    this.users += 1;
    if (this.users === 1 && this.routeId !== null) void this.refresh();
    return () => {
      this.users -= 1;
      if (!this.users) this.stopPolling();
    };
  }

  openRoute(id: number): void {
    if (id === this.routeId) return;
    this.stopPolling();
    this.asking?.unsubscribe();
    this.asking = null;
    this.routeId = id;
    this.turns.set([]);
    this.busy.set(false);
    this.lastAsk.set(null);
    this.notice.set('');
    this.unsent.set([]);
    this.jobs.set([]);
    this.sending.set(new Set());
    this.hidden.set(new Set());
    this.seen.set(new Set());
    void this.refresh();
  }

  job(slideKey: string, kind: MediaKind): LearningMediaJob | null {
    return this.jobs().find((job) => job.slide_key === slideKey && job.kind === kind) ?? null;
  }

  working(slideKey: string, kind: MediaKind): boolean {
    const piece = pieceOf({ slide_key: slideKey, kind });
    return this.sending().has(piece) || this.job(slideKey, kind)?.status === 'pending';
  }

  // ── Conversación ──

  ask(instruction: string, slideKey: string | null): void {
    const text = instruction.trim().slice(0, LEARNING_LIMITS.ai_instruction);
    const current = this.ctx.draft();
    if (!text || !current || this.routeId === null || this.busy()) return;
    // Sobre una propuesta sin aplicar, el cambio se pide sobre ella.
    const previous = this.open();
    const offer = previous?.offer ?? null;
    const draft = offer ? { ...offer.proposal.draft, revision: current.revision } : current;
    if (slideKey && !draft.slides.some((slide) => slide.key === slideKey)) {
      this.say({ role: 'assistant', text: 'Esa diapositiva no está en la propuesta. Pide el cambio para toda la ruta.', failed: true });
      return;
    }
    const history = this.turns()
      .filter((turn) => turn.text && !turn.failed)
      .slice(-HISTORY)
      .map(({ role, text: said }) => ({ role, text: said }));
    this.say({ role: 'user', text });
    this.lastAsk.set({ text, slideKey });
    this.busy.set(true);
    this.asking = this.api
      .propose(this.routeId, { instruction: text, slide_key: slideKey, draft, history })
      .subscribe({
        next: (proposal) => {
          if (previous) this.mark(previous.id, 'replaced');
          this.say({
            role: 'assistant',
            text: proposal.message,
            offer: refineProposal(offer, proposal, current, slideKey),
            state: 'open',
          });
          this.busy.set(false);
        },
        error: (error: unknown) => {
          this.say({ role: 'assistant', text: reasonOf(error), failed: true });
          this.busy.set(false);
        },
      });
  }

  retryAsk(): void {
    const last = this.lastAsk();
    if (last) this.ask(last.text, last.slideKey);
  }

  /** Queda en el editor como borrador, en un solo paso de «Deshacer». */
  async apply(): Promise<boolean> {
    const turn = this.open();
    const current = this.ctx.draft();
    if (!turn?.offer || !current) return false;
    this.notice.set('');
    const draft = mergeProposal(turn.offer, current);
    if (!draft) {
      this.notice.set('Esa diapositiva ya no está en la ruta. Descarta la propuesta.');
      return false;
    }
    if (!this.ctx.applyDraft(draft)) {
      this.notice.set('No pudimos poner la propuesta en el editor. Recarga la ruta y pídela de nuevo.');
      return false;
    }
    this.mark(turn.id, 'applied');
    const { proposal } = turn.offer;
    const changed = new Set(proposal.changed_slides);
    await this.create([
      ...draft.slides
        .filter((slide) => changed.has(slide.key) && learningScriptText(slide.script))
        .map((slide) => ({ kind: 'audio' as const, slide_key: slide.key })),
      ...proposal.image_prompts
        .filter(({ slide_key }) => draft.slides.some((slide) => slide.key === slide_key))
        .map(({ slide_key, prompt }) => ({ kind: 'image' as const, slide_key, prompt })),
    ]);
    return true;
  }

  discard(): void {
    const turn = this.open();
    if (turn) this.mark(turn.id, 'discarded');
  }

  // ── Voces e imágenes ──

  /** Guarda primero: la voz lee el guion guardado. */
  async create(items: readonly LearningMediaRequest[]): Promise<void> {
    const fresh = items.filter((item) => !this.sending().has(pieceOf(item)));
    const routeId = this.routeId;
    if (!fresh.length || routeId === null) return;
    const pieces = fresh.map(pieceOf);
    this.notice.set('');
    this.sending.update((set) => new Set([...set, ...pieces]));
    try {
      if (!(await this.ctx.flush())) {
        this.keepUnsent(fresh);
        this.notice.set(NOT_SAVED);
        return;
      }
      const jobs = await firstValueFrom(this.api.requestMedia(routeId, [...fresh]));
      if (this.routeId !== routeId) return;
      this.unsent.update((list) => list.filter((item) => !pieces.includes(pieceOf(item))));
      this.seen.update((set) => new Set([...set, ...pieces]));
      this.hidden.update((set) => new Set([...set].filter((piece) => !pieces.includes(piece))));
      const asked = new Set(jobs.map(pieceOf));
      this.jobs.update((list) => [...list.filter((job) => !asked.has(pieceOf(job))), ...jobs]);
      // Las que ya existían llegan listas: se ponen de una vez, sin volver a pagarlas.
      await this.deliver(jobs.filter((job) => job.status === 'ready'));
      this.schedule(POLL_MS);
    } catch (error) {
      if (this.routeId !== routeId) return;
      this.keepUnsent(fresh);
      this.notice.set(parseApiError(error).userMessage);
    } finally {
      this.sending.update((set) => new Set([...set].filter((piece) => !pieces.includes(piece))));
    }
  }

  retryUnsent(): Promise<void> {
    return this.create(this.unsent());
  }

  retryFailed(only?: LearningMediaJob): Promise<void> {
    const failed = only ? [only] : this.pieces().filter((job) => job.status === 'failed');
    return this.create(
      failed.map(({ kind, slide_key, prompt }) => ({ kind, slide_key, ...(prompt && { prompt }) })),
    );
  }

  hidePieces(): void {
    this.hidden.set(new Set(this.jobs().map(pieceOf)));
  }

  private async refresh(): Promise<void> {
    const routeId = this.routeId;
    if (routeId === null) return;
    try {
      const jobs = await firstValueFrom(this.api.media(routeId));
      if (this.routeId !== routeId || !this.users) return;
      const before = new Map(this.jobs().map((job) => [pieceOf(job), job.status]));
      const known = new Set(jobs.map(pieceOf));
      // Una pieza que se está pidiendo todavía puede venir con su estado viejo, y la que
      // no se pudo ni pedir (sin guion, por ejemplo) no está en el servidor.
      const kept = this.jobs().filter(
        (job) =>
          this.sending().has(pieceOf(job)) || (job.status === 'failed' && !known.has(pieceOf(job))),
      );
      const busy = new Set(kept.map(pieceOf));
      this.jobs.set([...jobs.filter((job) => !busy.has(pieceOf(job))), ...kept]);
      // Solo lo que se vio en curso: al abrir la ruta, lo listo ya está en su sitio.
      await this.deliver(
        jobs.filter((job) => job.status === 'ready' && before.get(pieceOf(job)) === 'pending'),
      );
      this.schedule(POLL_MS);
    } catch {
      // El trabajo sigue en el servidor: se vuelve a mirar en un rato.
      this.schedule(SLOW_POLL_MS);
    }
  }

  private async deliver(ready: readonly LearningMediaJob[]): Promise<void> {
    for (const { slide_key, image } of ready) if (image) this.ctx.useSlideImage(slide_key, image);
    if (ready.some((job) => job.kind === 'audio')) await this.ctx.refreshMedia();
  }

  private keepUnsent(items: readonly LearningMediaRequest[]): void {
    const again = new Set(items.map(pieceOf));
    this.unsent.update((list) => [...list.filter((item) => !again.has(pieceOf(item))), ...items]);
  }

  private schedule(ms: number): void {
    this.stopPolling();
    if (!this.users || !this.pending()) return;
    this.timer = setTimeout(() => void this.refresh(), ms);
  }

  private stopPolling(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private say(turn: Omit<AiTurn, 'id'>): void {
    this.turns.update((turns) => [...turns, { ...turn, id: this.nextId++ }]);
  }

  private mark(id: number, state: ProposalState): void {
    this.turns.update((turns) => turns.map((turn) => (turn.id === id ? { ...turn, state } : turn)));
  }
}

function reasonOf(error: unknown): string {
  if (error instanceof LearningProposalError) return error.message || NO_ANSWER;
  return error instanceof HttpErrorResponse && error.status ? parseApiError(error).userMessage : NO_ANSWER;
}

/** Una sesión por editor abierto; se va con él. */
@Injectable({ providedIn: 'root' })
class LearningAiSessions {
  private readonly api = inject(LearningAiService);
  private readonly sessions = new WeakMap<LearningEditorContext, LearningAiSession>();

  of(ctx: LearningEditorContext): LearningAiSession {
    const session = this.sessions.get(ctx) ?? new LearningAiSession(ctx, this.api);
    this.sessions.set(ctx, session);
    return session;
  }
}

/** Para el panel y los botones: la misma sesión en todos. Llamar en el constructor. */
export function useLearningAiSession(): LearningAiSession {
  const ctx = inject(LearningEditorContext);
  const session = inject(LearningAiSessions).of(ctx);
  inject(DestroyRef).onDestroy(session.attach());
  effect(() => {
    const id = ctx.routeId();
    if (id !== null) untracked(() => session.openRoute(id));
  });
  return session;
}
