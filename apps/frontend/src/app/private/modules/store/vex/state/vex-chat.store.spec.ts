import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { Observable, Subject, of, throwError } from 'rxjs';

import { PanelVoicePreferencesService } from '../../../../../core/services/panel-voice-preferences.service';
import { VexiApiService } from '../../../../../core/services/vexi-api.service';
import { VexiVoicePipelineService } from '../../../../../core/services/vexi-voice-pipeline.service';
import { VexiVoiceSafetyService } from '../../../../../core/services/vexi-voice-safety.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import {
  VexApiService,
  VexBackendConversation,
  VexBackendMessage,
  VexConversationsPage,
  VexStreamChunk,
} from '../services/vex-api.service';
import { VexTurnActivityService } from '../../../../../core/services/vex-turn-activity.service';
import { VexChatStore } from './vex-chat.store';

const SEARCH_DEBOUNCE_MS = 300;

interface IntentCall {
  conversation_id: number;
  content: string;
  options?: {
    skipUserMessage?: boolean;
    continuation?: string;
    batchId?: string;
    speak?: boolean;
  };
}

/**
 * In-memory `/store/ai-chat` of one user: the list carries no messages, the
 * detail carries them all, and — like the server — the user row of a turn is
 * written when its stream opens, before any answer exists.
 */
class FakeVexApi {
  rows: VexBackendConversation[] = [];
  detailCalls: number[] = [];
  listCalls: Array<{ page?: number; search?: string }> = [];
  intents: IntentCall[] = [];
  streams: Subject<VexStreamChunk>[] = [];
  attaches: Array<{ stream_id: string; after: number }> = [];
  /** `false` reproduces a stream that never reached the server. */
  storeUserRowOnStream = true;
  failDetail = false;
  failListPages = new Set<number>();
  totalPages = 1;
  private next_message_id = 100;
  private pending = new Map<string, IntentCall>();

  listConversations(params?: {
    page?: number;
    limit?: number;
    search?: string;
  }): Observable<VexConversationsPage> {
    this.listCalls.push({ page: params?.page, search: params?.search });
    if (this.failListPages.has(params?.page ?? 1)) {
      return throwError(() => new Error('boom'));
    }
    const term = (params?.search ?? '').toLowerCase();
    const data = this.rows
      .filter((r) => !term || (r.title ?? '').toLowerCase().includes(term))
      .map((r) => ({ ...r, messages: undefined }));
    return of({
      data,
      meta: {
        total: data.length,
        page: params?.page ?? 1,
        limit: params?.limit ?? 30,
        totalPages: this.totalPages,
      },
    });
  }

  getConversation(id: number): Observable<VexBackendConversation> {
    this.detailCalls.push(id);
    if (this.failDetail) return throwError(() => new Error('boom'));
    const row = this.rows.find((r) => r.id === id);
    if (!row) return throwError(() => ({ status: 404 }));
    return of({ ...row, messages: [...(row.messages ?? [])] });
  }

  createStreamIntent(
    conversation_id: number,
    content: string,
    options?: IntentCall['options'],
  ): Observable<string> {
    const call = { conversation_id, content, options };
    this.intents.push(call);
    const stream_id = `stream-${this.intents.length}`;
    this.pending.set(stream_id, call);
    return of(stream_id);
  }

  streamConversation(
    conversation_id: number,
    stream_id: string,
    after?: number,
  ): Observable<VexStreamChunk> {
    if (after !== undefined) this.attaches.push({ stream_id, after });
    const call = this.pending.get(stream_id);
    const row = this.rows.find((r) => r.id === conversation_id);
    if (
      this.storeUserRowOnStream &&
      row &&
      call &&
      !call.options?.skipUserMessage &&
      !call.options?.continuation
    ) {
      row.messages = [
        ...(row.messages ?? []),
        message(this.next_message_id++, 'user', call.content),
      ];
    }
    const subject = new Subject<VexStreamChunk>();
    this.streams.push(subject);
    return subject.asObservable();
  }

  requestStepConfirmation(): Observable<{ confirmation_token: string }> {
    return of({ confirmation_token: 'once' });
  }

  /** The change being applied: the test decides when the server answers. */
  applying = new Subject<{ step_status: string; plan_status: string }>();
  applyConfirmation(): Observable<unknown> {
    return this.applying.asObservable();
  }

  synthesizeSpeech: jasmine.Spy = jasmine
    .createSpy('synthesizeSpeech')
    .and.returnValue(
      of({
        segments: [{ index: 0, audio_base64: 'QUJD', content_type: 'audio/mpeg' }],
        complete: true,
      }),
    );

  userRows(conversation_id: number): string[] {
    return (this.rows.find((r) => r.id === conversation_id)?.messages ?? [])
      .filter((m) => m.role === 'user')
      .map((m) => m.content);
  }
}

function message(
  id: number,
  role: VexBackendMessage['role'],
  content: string,
): VexBackendMessage {
  return {
    id,
    role,
    content,
    tool_calls: null,
    metadata: null,
    created_at: '2026-11-20T15:00:00Z',
  };
}

function conversation(
  id: number,
  title: string,
  messages: VexBackendMessage[],
): VexBackendConversation {
  return {
    id,
    title,
    status: 'active',
    metadata: { agent_key: 'vex' },
    created_at: '2026-11-20T14:00:00Z',
    updated_at: `2026-11-20T15:0${id}:00Z`,
    messages,
  };
}

/** The server side of «Vex keeps working»: stops, marks seen, lists turns. */
class FakeTurnActivity {
  calls: string[] = [];
  statuses = new Map<number, string>();
  finishStop: (() => void) | null = null;
  holdStop = false;
  start(): void {
    this.calls.push('start');
  }
  stop(): void {
    this.calls.push('leave');
  }
  setOpen(id: number | null): void {
    this.calls.push(`open:${id}`);
  }
  watch(id: number): void {
    this.calls.push(`watch:${id}`);
  }
  markSeen(id: number, stream_id?: string | null): void {
    this.calls.push(`seen:${id}:${stream_id}`);
  }
  statusOf(id: number): string | null {
    return this.statuses.get(id) ?? null;
  }
  stopTurn(id: number, stream_id?: string): Promise<void> {
    this.calls.push(`stop:${id}:${stream_id}`);
    if (!this.holdStop) return Promise.resolve();
    return new Promise((resolve) => (this.finishStop = resolve));
  }
  only(kind: string): string[] {
    return this.calls.filter((call) => call.startsWith(kind));
  }
}

/** Lets every promise chain queued by the store settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 24; i++) await Promise.resolve();
}

describe('VexChatStore', () => {
  let api: FakeVexApi;
  let activity: FakeTurnActivity;
  let store: VexChatStore;
  let panelVoice: PanelVoicePreferencesService;
  let spoken_streams: string[];
  let device_spoken: string[];
  let toast_info: string[];

  beforeEach(async () => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(PanelVoicePreferencesService.STORAGE_PREFIX)) {
        localStorage.removeItem(key);
      }
    }
    spoken_streams = [];
    device_spoken = [];
    toast_info = [];
    jasmine.clock().install().mockDate();
    api = new FakeVexApi();
    activity = new FakeTurnActivity();
    api.rows = [
      conversation(1, 'Ventas de la semana', [
        message(11, 'user', '¿Cuánto vendí esta semana?'),
        message(12, 'assistant', 'Vendiste 42 pedidos.'),
      ]),
      conversation(2, 'Inventario bajo', [
        message(21, 'user', '¿Qué productos están por agotarse?'),
        message(22, 'assistant', 'Tres productos están bajo el mínimo.'),
      ]),
    ];
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        VexChatStore,
        { provide: VexApiService, useValue: api },
        { provide: VexTurnActivityService, useValue: activity },
        {
          provide: VexiVoicePipelineService,
          useValue: {
            primeAudio: () => undefined,
            interrupt: () => undefined,
            startTurn: (stream_id: string) => spoken_streams.push(stream_id),
            finishTurn: () => undefined,
            enqueue: () => undefined,
            speakWithDevice: (_turnId: string, text: string) => {
              device_spoken.push(text);
              return Promise.resolve({ ok: true });
            },
          },
        },
        {
          provide: VexiVoiceSafetyService,
          useValue: { invalidate: () => undefined },
        },
        { provide: VexiApiService, useValue: {} },
        {
          provide: ToastService,
          useValue: {
            error: () => undefined,
            success: () => undefined,
            info: (msg: string) => toast_info.push(msg),
            warning: () => undefined,
          },
        },
      ],
    });
    store = TestBed.inject(VexChatStore);
    panelVoice = TestBed.inject(PanelVoicePreferencesService);
    panelVoice.setMode('vendix');
    await settle();
  });

  afterEach(() => {
    jasmine.clock().uninstall();
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(PanelVoicePreferencesService.STORAGE_PREFIX)) {
        localStorage.removeItem(key);
      }
    }
  });

  async function search(term: string): Promise<void> {
    store.setSearchTerm(term);
    jasmine.clock().tick(SEARCH_DEBOUNCE_MS);
    await settle();
  }

  async function open(id: string): Promise<void> {
    store.selectConversation(id);
    await settle();
  }

  /** The server never hears of the turn: past the grace it is a cut answer. */
  async function giveUpOnTurn(): Promise<void> {
    await settle();
    for (const ms of [1_000, 2_000, 4_000, 8_000]) {
      jasmine.clock().tick(ms);
      await settle();
    }
  }

  describe('opening a conversation after a search (B2)', () => {
    it('shows the messages of a conversation the search had dropped from the list', async () => {
      await open('1');
      expect(store.active_conversation()?.messages.length).toBe(2);
      await open('2');
      expect(store.active_conversation()?.messages.length).toBe(2);

      // The search matches B only: A leaves the list.
      await search('inventario');
      expect(store.conversations().map((c) => c.id)).toEqual(['2']);

      await search('');
      expect(
        store
          .conversations()
          .map((c) => c.id)
          .sort(),
      ).toEqual(['1', '2']);

      await open('1');
      const thread = store.active_conversation();
      expect(thread?.id).toBe('1');
      expect(thread?.messages.map((m) => m.content)).toEqual([
        '¿Cuánto vendí esta semana?',
        'Vendiste 42 pedidos.',
      ]);
      expect(store.loading_thread()).toBe(false);
    });

    it('keeps the open conversation and its messages while a search hides it', async () => {
      await open('1');
      await search('inventario');
      // A is open: it stays in memory (not in the filtered list) with its thread.
      expect(store.conversations().map((c) => c.id)).toEqual(['2']);
      expect(store.active_conversation()?.messages.length).toBe(2);
      await search('');
      expect(store.active_conversation()?.messages.length).toBe(2);
    });

    it('does not fetch again a thread that is still in memory', async () => {
      await open('1');
      await open('2');
      await open('1');
      expect(api.detailCalls.filter((id) => id === 1).length).toBe(1);
    });
  });

  describe('retrying a cut answer (B3)', () => {
    const QUESTION = '¿Cuál fue mi mejor día?';

    async function askAndCut(): Promise<void> {
      await open('1');
      store.sendMessage(QUESTION);
      await settle();
      api.streams[api.streams.length - 1].error(new Error('cut'));
      await giveUpOnTurn();
    }

    it('marks the cut answer as retryable and leaves the question stored once', async () => {
      await askAndCut();
      expect(api.intents.length).toBe(1);
      expect(api.intents[0].options?.skipUserMessage).toBeUndefined();
      const last = store.active_conversation()?.messages.at(-1);
      expect(last?.role).toBe('agent');
      expect(last?.can_retry).toBe(true);
      expect(api.userRows(1).filter((c) => c === QUESTION).length).toBe(1);
    });

    it('does not store the question a second time on retry', async () => {
      await askAndCut();

      await store.retryAnswer();
      await settle();

      expect(api.intents.length).toBe(2);
      expect(api.intents[1].content).toBe(QUESTION);
      expect(api.intents[1].options?.skipUserMessage).toBe(true);
      // What a reload would show: the question once.
      expect(api.userRows(1).filter((c) => c === QUESTION).length).toBe(1);
      // And the thread on screen: one question, one fresh answer in progress.
      const messages = store.active_conversation()?.messages ?? [];
      expect(messages.filter((m) => m.content === QUESTION).length).toBe(1);
      expect(messages.filter((m) => m.can_retry).length).toBe(0);
      expect(messages.at(-1)?.streaming).toBe(true);
    });

    it('still stores the question when the cut turn never reached the server', async () => {
      api.storeUserRowOnStream = false;
      await askAndCut();
      expect(api.userRows(1).filter((c) => c === QUESTION).length).toBe(0);

      api.storeUserRowOnStream = true;
      await store.retryAnswer();
      await settle();

      expect(api.intents[1].options?.skipUserMessage).toBeUndefined();
      expect(api.userRows(1).filter((c) => c === QUESTION).length).toBe(1);
    });

    it('assumes the question is stored when the server cannot be read', async () => {
      await askAndCut();
      api.failDetail = true;

      await store.retryAnswer();
      await settle();

      expect(api.intents[1].options?.skipUserMessage).toBe(true);
      expect(api.userRows(1).filter((c) => c === QUESTION).length).toBe(1);
    });

    it('ignores a second click while the retry is starting', async () => {
      await askAndCut();
      const first = store.retryAnswer();
      const second = store.retryAnswer();
      await Promise.all([first, second]);
      await settle();
      expect(api.intents.length).toBe(2);
    });

    it('a message that was never sent is resent with its user row', async () => {
      await open('1');
      const failing = spyOn(api, 'createStreamIntent').and.returnValue(
        throwError(() => new Error('offline')),
      );
      store.sendMessage(QUESTION);
      await settle();
      const unsent = store
        .active_conversation()
        ?.messages.find((m) => m.send_failed);
      expect(unsent?.content).toBe(QUESTION);

      failing.and.callThrough();
      store.retrySend(unsent!.id);
      await settle();
      expect(api.intents.length).toBe(1);
      expect(api.intents[0].options?.skipUserMessage).toBeUndefined();
      expect(api.userRows(1).filter((c) => c === QUESTION).length).toBe(1);
    });
  });

  describe('turn closed incomplete: «Continuar» (pending_continuation)', () => {
    async function askAndLeavePending(): Promise<void> {
      await open('1');
      store.sendMessage('Revisa el inventario');
      await settle();
      const stream = api.streams.at(-1)!;
      stream.next({ type: 'text', content: 'Ya voy a revisar.' } as VexStreamChunk);
      stream.next({ type: 'done', pending_continuation: true } as VexStreamChunk);
      stream.complete();
      await settle();
    }

    it('marks the answer when the done frame says the turn stayed pending', async () => {
      await askAndLeavePending();
      const last = store.active_conversation()?.messages.at(-1);
      expect(last?.role).toBe('agent');
      expect(last?.pending_continuation).toBeTrue();
      expect(last?.streaming).toBeFalse();
    });

    it('a normally closed answer offers nothing', async () => {
      await open('1');
      store.sendMessage('Hola');
      await settle();
      api.streams.at(-1)!.next({ type: 'done' } as VexStreamChunk);
      api.streams.at(-1)!.complete();
      await settle();
      expect(store.active_conversation()?.messages.at(-1)?.pending_continuation).toBeFalsy();
    });

    it('«Continuar» sends the next turn through sendMessage and drops the offer', async () => {
      await askAndLeavePending();
      const pending = store.active_conversation()!.messages.at(-1)!;

      store.continuePending(pending.id);
      await settle();

      expect(api.intents.length).toBe(2);
      expect(api.intents[1].content).toBe('Continúa con lo que quedó pendiente.');
      const messages = store.active_conversation()?.messages ?? [];
      expect(messages.find((m) => m.id === pending.id)?.pending_continuation).toBeFalse();
      expect(messages.at(-1)?.streaming).toBeTrue();
    });

    it('a reload keeps the offer from the persisted metadata', async () => {
      const pending = message(14, 'assistant', 'Ya voy a revisar.');
      pending.metadata = { pending_continuation: true, pending_text: 'Ya voy a revisar.' };
      api.rows[0].messages = [message(13, 'user', 'Revisa el inventario'), pending];
      await open('1');
      expect(store.active_conversation()?.messages.at(-1)?.pending_continuation).toBeTrue();
    });
  });

  describe('«Pensando» never outlives its turn', () => {
    async function ask(): Promise<void> {
      await open('1');
      store.sendMessage('¿Cuánto vendí hoy?');
      await settle();
      expect(store.is_agent_typing()).toBe(true);
    }

    function streamingIn(id: string): number {
      return (
        store.conversations().find((c) => c.id === id)?.messages ?? []
      ).filter((m) => m.streaming).length;
    }

    it('ends with the done frame', async () => {
      await ask();
      api.streams.at(-1)!.next({ type: 'done' } as VexStreamChunk);
      await settle();
      expect(store.is_agent_typing()).toBe(false);
      expect(streamingIn('1')).toBe(0);
    });

    it('ends when the stream closes without done or error, as a cut answer', async () => {
      await ask();
      api.streams.at(-1)!.complete();
      await giveUpOnTurn();
      expect(store.is_agent_typing()).toBe(false);
      expect(streamingIn('1')).toBe(0);
      expect(store.active_conversation()?.messages.at(-1)?.can_retry).toBe(true);
    });

    it('ends when the person opens another conversation mid-turn', async () => {
      await ask();
      await open('2');
      expect(store.is_agent_typing()).toBe(false);
      expect(streamingIn('1')).toBe(0);
    });

    it('ends when the person starts a new conversation mid-turn', async () => {
      await ask();
      store.newConversation();
      await settle();
      expect(store.is_agent_typing()).toBe(false);
      expect(streamingIn('1')).toBe(0);
    });
  });

  describe('Vex keeps working when the person leaves', () => {
    const RUNNING = { stream_id: 'stream-1', status: 'running' as const };
    const messages = () => store.active_conversation()?.messages ?? [];
    async function ask(): Promise<void> {
      await open('1');
      store.sendMessage('Revisa el inventario');
      await settle();
      api.streams.at(-1)!.next({ type: 'text', content: 'Miro' });
    }

    it('leaving never stops the turn; coming back attaches to it and shows the text once', async () => {
      await ask();
      api.rows[0].turn = RUNNING;
      await open('2');
      expect(activity.only('stop')).toEqual([]);
      expect(activity.only('watch')).toEqual(['watch:1']);

      await open('1');
      expect(api.attaches).toEqual([{ stream_id: 'stream-1', after: 0 }]);
      expect(api.intents.length).toBe(1);
      expect(store.is_agent_typing()).toBeTrue();
      const live = api.streams.at(-1)!;
      live.next({ type: 'text', content: 'Miro el inventario.' });
      expect(messages().map((m) => m.content)).toEqual([
        '¿Cuánto vendí esta semana?',
        'Vendiste 42 pedidos.',
        'Revisa el inventario',
        'Miro el inventario.',
      ]);
      live.next({ type: 'done' });
      live.complete();
      await settle();
      expect(store.is_agent_typing()).toBeFalse();
      expect(activity.only('seen')).toEqual(['seen:1:stream-1']);
    });

    it('closing the Vex window follows the turn from outside, without stopping it', async () => {
      await ask();
      TestBed.resetTestingModule();
      expect(activity.only('stop')).toEqual([]);
      expect(activity.calls).toContain('watch:1');
    });

    it('«Detener» does stop it, and the next message waits for that', async () => {
      await ask();
      activity.holdStop = true;
      store.stopStream();
      expect(activity.only('stop')).toEqual(['stop:1:stream-1']);
      expect(store.is_agent_typing()).toBeFalse();

      store.sendMessage('Otra cosa');
      await settle();
      expect(api.intents.length).toBe(1);
      activity.finishStop!();
      await settle();
      expect(api.intents.length).toBe(2);
    });

    it('«Detener» before the server answered stops the turn as soon as it has an id', async () => {
      await open('1');
      const intent = new Subject<string>();
      spyOn(api, 'createStreamIntent').and.returnValue(intent);
      store.sendMessage('Hola');
      await settle();
      store.stopStream();
      intent.next('stream-late');
      intent.complete();
      await settle();
      expect(activity.only('stop')).toEqual([
        'stop:1:undefined',
        'stop:1:stream-late',
      ]);
      expect(api.streams.length).toBe(0);
    });

    it('a dropped connection shows the answer the server finished meanwhile', async () => {
      await ask();
      api.rows[0].turn = { stream_id: 'stream-1', status: 'done' };
      api.rows[0].messages = [
        ...api.rows[0].messages!,
        {
          ...message(99, 'assistant', 'Miro el inventario: todo bien.'),
          metadata: { stream_id: 'stream-1' },
        },
      ];
      api.streams.at(-1)!.error(new Error('cut'));
      await settle();
      expect(messages().at(-1)?.content).toBe('Miro el inventario: todo bien.');
      expect(messages().some((m) => m.error || m.can_retry)).toBeFalse();
      expect(store.is_agent_typing()).toBeFalse();
    });

    it('without signal it keeps trying and picks the turn up when the signal is back', async () => {
      await ask();
      api.failDetail = true;
      api.streams.at(-1)!.error(new Error('cut'));
      await settle();
      expect(store.is_agent_typing()).toBeTrue();
      expect(store.stream_progress()).toBe('Reconectando con Vex…');

      api.failDetail = false;
      api.rows[0].turn = RUNNING;
      window.dispatchEvent(new Event('online'));
      await settle();
      expect(api.attaches.length).toBe(1);
      expect(messages().filter((m) => m.streaming).length).toBe(1);
      expect(messages().some((m) => m.can_retry)).toBeFalse();
    });

    it('a server restart shows it was interrupted, with a retry that does not repeat the question', async () => {
      api.rows[0].messages!.push(message(13, 'user', 'Revisa el inventario'));
      api.rows[0].turn = {
        stream_id: 'dead',
        status: 'interrupted',
        error_code: 'AI_CHAT_009',
      };
      await open('1');
      expect(messages().at(-1)?.error).toContain('se interrumpió');
      expect(api.intents.length).toBe(0);
      await store.retryAnswer();
      await settle();
      expect(api.intents.length).toBe(1);
      expect(api.intents[0].options?.skipUserMessage).toBeTrue();
    });

    it('a blink of signal right after sending waits for the turn to start on its own', async () => {
      await open('1');
      store.sendMessage('Revisa el inventario');
      await settle();
      api.streams.at(-1)!.error(new Error('cut'));
      await settle();
      // The server does not know the turn yet: nothing is called lost.
      expect(store.is_agent_typing()).toBeTrue();
      expect(messages().some((m) => m.error)).toBeFalse();

      api.rows[0].turn = RUNNING;
      jasmine.clock().tick(1_000);
      await settle();
      expect(api.attaches.length).toBe(1);
      expect(messages().some((m) => m.error || m.can_retry)).toBeFalse();
    });

    it('a continuation cut by a restart offers «Continuar», also after a reload', async () => {
      api.rows[0].turn = {
        stream_id: 'dead',
        status: 'interrupted',
        error_code: 'AI_CHAT_009',
        continuation: true,
        seen: true,
      };
      await open('1');
      const notice = messages().at(-1)!;
      expect(notice.error).toContain('se interrumpió');
      expect(notice.can_retry).toBeFalse();
      expect(notice.can_continue).toBeTrue();

      store.continuePending(notice.id);
      await settle();
      expect(api.intents.map((i) => i.content)).toEqual([
        'Continúa con lo que quedó pendiente.',
      ]);
      expect(messages().some((m) => m.error)).toBeFalse();
    });

    describe('approving a card and leaving', () => {
      const planOf = () => messages().at(-1)!.plan!;
      async function approveChange(): Promise<void> {
        api.rows[0].messages!.push({
          ...message(13, 'assistant', 'Te propongo este cambio.'),
          metadata: {
            plan: {
              plan_id: 'p1',
              status: 'approved',
              steps: [
                { step_id: 's1', tool: 'x', irreversible: true, arguments: {} },
              ],
            },
          },
        });
        await open('1');
        store.toggleVoiceMode();
        store.approveStep(messages().at(-1)!.id, planOf(), 's1');
        await settle();
      }
      const applied = async () => {
        api.applying.next({ step_status: 'applied', plan_status: 'applied' });
        api.applying.complete();
        await settle();
      };
      const continuedAlone = () => {
        expect(api.intents).toEqual([
          {
            conversation_id: 1,
            content: '',
            options: { continuation: 'approved', skipUserMessage: true },
          },
        ]);
        expect(api.streams.length).toBe(0);
        expect(spoken_streams).toEqual([]);
        expect(activity.only('seen')).toEqual([]);
      };

      it('one change, Vex closed: it goes on without a stream or voice and is announced', async () => {
        await approveChange();
        TestBed.resetTestingModule();
        expect(activity.only('watch')).toEqual(['watch:1']);
        await applied();
        continuedAlone();
        expect(activity.only('watch')).toEqual(['watch:1', 'watch:1']);
      });

      it('one change, looking at another chat: that chat is left alone', async () => {
        await approveChange();
        await open('2');
        await applied();
        continuedAlone();
        expect(store.active_id()).toBe('2');
        expect(store.is_agent_typing()).toBeFalse();
        expect(activity.only('watch')).toEqual(['watch:1', 'watch:1']);
      });

      it('one change, still there: Vex goes on in front of the person, as always', async () => {
        await approveChange();
        await applied();
        expect(api.streams.length).toBe(1);
        expect(spoken_streams).toEqual(['stream-1']);
        expect(activity.only('watch')).toEqual([]);
      });

      it('several changes: leaving while they apply is leaving Vex at work', async () => {
        await open('1');
        store.decisionStarted('b-1');
        TestBed.resetTestingModule();
        expect(activity.only('watch')).toEqual(['watch:1']);
      });

      it('several changes already applied: leaving watches nothing', async () => {
        await open('1');
        store.decisionStarted('b-1');
        store.decisionEnded('b-1');
        TestBed.resetTestingModule();
        expect(activity.only('watch')).toEqual([]);
      });
    });

    describe('a task that did not fit in one turn', () => {
      const BUSY = new HttpErrorResponse({
        status: 409,
        error: { error_code: 'AI_CHAT_008' },
      });
      async function runOutOfTime(): Promise<void> {
        const live = api.streams.at(-1)!;
        live.next({ type: 'plan_continue' });
        live.next({ type: 'done' });
        live.complete();
        await settle();
      }

      it('goes on in front of the person, who can still stop it', async () => {
        await ask();
        await runOutOfTime();
        expect(api.intents.length).toBe(2);
        expect(api.intents[1].content).toBe('');
        expect(api.intents[1].options?.continuation).toBe('resume');
        expect(store.is_agent_typing()).toBeTrue();
        api.streams.at(-1)!.next({ type: 'text', content: 'Terminé.' });
        expect(messages().at(-1)?.content).toBe('Terminé.');
        store.stopStream();
        expect(activity.only('stop')).toEqual(['stop:1:stream-2']);
      });

      it('a turn that wrote nothing leaves no empty bubble', async () => {
        await open('1');
        store.sendMessage('Revisa el inventario');
        await settle();
        await runOutOfTime();
        expect(messages().filter((m) => !m.content).length).toBe(1);
      });

      it('an ordinary end does not ask for another turn', async () => {
        await ask();
        api.streams.at(-1)!.next({ type: 'done' });
        api.streams.at(-1)!.complete();
        await settle();
        expect(api.intents.length).toBe(1);
      });

      it('when the server went first, waits as working and shows that turn', async () => {
        await ask();
        spyOn(api, 'createStreamIntent').and.returnValue(throwError(() => BUSY));
        await runOutOfTime();
        expect(store.is_agent_typing()).toBeTrue();
        expect(messages().some((m) => m.error)).toBeFalse();
        api.rows[0].turn = {
          stream_id: 'stream-server',
          status: 'running',
          continuation: true,
        };
        jasmine.clock().tick(1_500);
        await settle();
        expect(api.attaches).toEqual([{ stream_id: 'stream-server', after: 0 }]);
        api.streams.at(-1)!.next({ type: 'text', content: 'Terminé.' });
        expect(messages().at(-1)?.content).toBe('Terminé.');
      });

      it('opened between two turns, it goes on instead of looking finished', async () => {
        api.rows[0].turn = {
          stream_id: 'stream-0',
          status: 'done',
          resuming: true,
        };
        await open('1');
        expect(api.intents.map((i) => i.options?.continuation)).toEqual([
          'resume',
        ]);
        expect(store.is_agent_typing()).toBeTrue();
      });

      it('a card decided meanwhile goes first', async () => {
        await ask();
        store.continueBatchDecision('b-1', 'approved', 1);
        await runOutOfTime();
        expect(api.intents.length).toBe(2);
        expect(api.intents[1].options?.batchId).toBe('b-1');
      });

      it('never chains more than three turns by itself', async () => {
        await ask();
        for (let i = 0; i < 5; i++) await runOutOfTime();
        expect(api.intents.length).toBe(4);
        expect(store.is_agent_typing()).toBeFalse();
        expect(messages().at(-1)?.pending_continuation).toBeTrue();
      });
    });

    it('a second tab keeps its unsent text and shows the turn that is running', async () => {
      await open('1');
      api.rows[0].turn = RUNNING;
      spyOn(api, 'createStreamIntent').and.returnValue(
        throwError(
          () =>
            new HttpErrorResponse({
              status: 409,
              error: { error_code: 'AI_CHAT_008' },
            }),
        ),
      );
      store.sendMessage('Y otra cosa');
      await settle();
      expect(api.attaches.length).toBe(1);
      const unsent = messages().filter((m) => m.send_failed);
      expect(unsent.map((m) => m.content)).toEqual(['Y otra cosa']);
      expect(messages().filter((m) => m.streaming).length).toBe(1);
    });
  });

  describe('message read aloud (T6)', () => {
    it('points at the answer of the spoken turn, even after a newer written one', async () => {
      await open('1');
      // The mic is input only: the answer is spoken because voice mode (waves) is on.
      store.toggleVoiceMode();
      store.sendVoiceMessage('¿Cómo cerró la caja?');
      await settle();
      expect(spoken_streams.length).toBe(1);
      const spoken = store.active_conversation()?.messages.at(-1);
      expect(spoken?.role).toBe('agent');
      expect(store.spoken_message_id()).toBe(spoken!.id);

      api.streams.at(-1)!.next({ type: 'done' } as VexStreamChunk);
      api.streams.at(-1)!.complete();
      await settle();
      // Voice mode off: the next turn is written only.
      store.toggleVoiceMode();
      store.sendMessage('Gracias');
      await settle();

      const last = store.active_conversation()?.messages.at(-1);
      expect(last?.id).not.toBe(spoken!.id);
      // The audio that may still be playing belongs to the earlier answer.
      expect(store.spoken_message_id()).toBe(spoken!.id);
    });

    it('a written turn is never marked as spoken', async () => {
      await open('1');
      store.sendMessage('Hola');
      await settle();
      expect(spoken_streams.length).toBe(0);
      expect(store.spoken_message_id()).toBeNull();
    });
  });

  describe('loading more chats (N1)', () => {
    beforeEach(async () => {
      api.totalPages = 2;
      await search('ventas');
      await search('');
      expect(store.has_more()).toBe(true);
    });

    it('stops asking after a failed page until the person retries', async () => {
      api.failListPages.add(2);
      const before = api.listCalls.length;

      store.loadMore();
      await settle();
      expect(api.listCalls.length).toBe(before + 1);
      expect(store.load_more_failed()).toBe(true);
      expect(store.loading_more()).toBe(false);

      // The end of the list is still in view: the observer keeps firing.
      store.loadMore();
      store.loadMore();
      store.loadMore();
      await settle();
      expect(api.listCalls.length).toBe(before + 1);

      api.failListPages.clear();
      store.retryLoadMore();
      await settle();
      expect(api.listCalls.length).toBe(before + 2);
      expect(api.listCalls.at(-1)?.page).toBe(2);
      expect(store.load_more_failed()).toBe(false);
    });

    it('keeps the chats already listed when a page fails', async () => {
      api.failListPages.add(2);
      store.loadMore();
      await settle();
      expect(
        store
          .conversations()
          .map((c) => c.id)
          .sort(),
      ).toEqual(['1', '2']);
    });
  });

  describe('purging a conversation (FQ2 · P1-1)', () => {
    const fail = (status: number, error_code?: string) => {
      (api as unknown as { purgeConversation: () => Observable<never> }).purgeConversation = () =>
        throwError(() => ({ status, error: { statusCode: status, ...(error_code ? { error_code } : {}) } }));
    };
    const ids = () => store.conversations().map((c) => c.id).sort();

    it('409 from the purge itself still means a task is running', async () => {
      fail(409);
      expect(await store.purgeConversation('1')).toBe('running');
      expect(ids()).toEqual(['1', '2']);
    });

    it('409 SYS_IN_USE_001 (data safety net) is a plain failure, not «running»', async () => {
      fail(409, 'SYS_IN_USE_001');
      expect(await store.purgeConversation('1')).toBe('failed');
      expect(ids()).toEqual(['1', '2']);
    });

    it('404 SYS_RECORD_MISSING_001 does not forget the conversation locally', async () => {
      fail(404, 'SYS_RECORD_MISSING_001');
      expect(await store.purgeConversation('1')).toBe('failed');
      expect(ids()).toEqual(['1', '2']);
    });

    it('plain 404 still forgets the conversation (previous behavior)', async () => {
      fail(404);
      expect(await store.purgeConversation('1')).toBe('failed');
      expect(ids()).toEqual(['2']);
    });
  });

  describe('«Contexto N %» after a reload (F3 FIX B1)', () => {
    const budget = (tokens: number) => ({
      estimated_input_tokens: tokens,
      omitted_messages: 0,
      context_window_tokens: 100000,
      provenance: 'configured' as const,
      method: 'conservative_estimate' as const,
    });

    it('shows the budget persisted with the newest answer, warning included', async () => {
      const older = message(12, 'assistant', 'Vendiste 42 pedidos.');
      older.metadata = { context_budget: budget(40000) };
      const newest = message(14, 'assistant', 'Listo.');
      newest.metadata = { context_budget: budget(78000) };
      api.rows[0].messages = [
        message(11, 'user', '¿Cuánto vendí esta semana?'),
        older,
        message(13, 'user', '¿Y el mes?'),
        newest,
      ];
      await open('1');
      expect(store.context_percent()).toBe(78);
      expect(store.context_warning()).toBeTrue();
    });

    it('warns at the threshold stamped on the budget, the one the server compacts at (F3 P1-2)', async () => {
      const newest = message(14, 'assistant', 'Listo.');
      newest.metadata = {
        context_budget: { ...budget(60000), max_output_tokens: 8192, compaction_percent: 54 },
      };
      api.rows[0].messages = [message(13, 'user', '¿Y el mes?'), newest];
      await open('1');
      expect(store.context_percent()).toBe(60);
      expect(store.context_warning()).toBeTrue();
    });

    it('shows no ring when no answer carries a budget', async () => {
      await open('2');
      expect(store.context_percent()).toBeNull();
      expect(store.context_warning()).toBeFalse();
    });
  });

  describe('QUI-1295 · batch continuation, reload resume and writing while resuming', () => {
    it('continueBatchDecision opens continuation stream with batchId, voice flag and no duplicate local trigger', async () => {
      await open('1');
      store.toggleVoiceMode();
      store.continueBatchDecision('b-445', 'approved', 1);
      await settle();

      expect(api.intents.length).toBe(1);
      expect(api.intents[0]).toEqual({
        conversation_id: 1,
        content: '',
        options: {
          continuation: 'approved',
          batchId: 'b-445',
          skipUserMessage: true,
          speak: true,
        },
      });
      expect(store.is_agent_typing()).toBeTrue();
      expect(store.is_resuming()).toBeTrue();

      // Second trigger for the same batch id is ignored locally.
      store.continueBatchDecision('b-445', 'approved', 1);
      await settle();
      expect(api.intents.length).toBe(1);

      api.streams[0].next({ type: 'text', content: 'Listo, ahora propongo la receta.' });
      api.streams[0].next({ type: 'done', message_id: 201 });
      api.streams[0].complete();

      expect(store.is_agent_typing()).toBeFalse();
      expect(store.is_resuming()).toBeFalse();
      const msgs = store.active_conversation()!.messages;
      expect(msgs[msgs.length - 1].content).toBe('Listo, ahora propongo la receta.');
      // No fabricated user message.
      expect(msgs.filter((m) => m.role === 'user').length).toBe(1);
    });

    it('removes empty placeholder bubble if server returns silent no-op (another tab already resumed)', async () => {
      await open('1');
      const beforeCount = store.active_conversation()!.messages.length;
      store.continueBatchDecision('b-dup', 'approved', 1);
      await settle();
      expect(store.active_conversation()!.messages.length).toBe(beforeCount + 1);

      api.streams[0].next({ type: 'done' });
      api.streams[0].complete();

      expect(store.active_conversation()!.messages.length).toBe(beforeCount);
      expect(store.is_resuming()).toBeFalse();
    });

    it('reload right after approve automatically resumes when server reports pending_batch_continuation', async () => {
      api.rows[0].pending_batch_continuation = {
        batch_id: 'b-reload',
        continuation: 'approved',
      };
      await open('1');
      await settle();

      expect(api.intents.length).toBe(1);
      expect(api.intents[0].options?.batchId).toBe('b-reload');
      expect(api.intents[0].options?.continuation).toBe('approved');
    });

    it('writing a message while Vex is resuming preempts continuation and sends user message without losing it', async () => {
      await open('1');
      store.continueBatchDecision('b-preempt', 'approved', 1);
      await settle();
      expect(store.is_resuming()).toBeTrue();

      store.sendMessage('Ponle doble queso por favor');
      await settle();

      expect(api.intents.length).toBe(2);
      expect(api.intents[1].content).toBe('Ponle doble queso por favor');
      expect(store.is_resuming()).toBeFalse();
      const msgs = store.active_conversation()!.messages;
      expect(msgs.some((m) => m.role === 'user' && m.content === 'Ponle doble queso por favor')).toBeTrue();
    });

    it('a card decided while Vex is still writing waits for that turn and then resumes (MAJOR-1)', async () => {
      await open('1');
      store.sendMessage('Crea los insumos y la receta');
      await settle();
      expect(api.intents.length).toBe(1);

      // The card is approved before Vex finished the proposing turn.
      store.continueBatchDecision('b-mid', 'approved', 1);
      await settle();
      expect(api.intents.length).toBe(1);
      expect(store.is_agent_typing()).toBeTrue();

      api.streams[0].next({ type: 'text', content: 'Aprueba la tarjeta y sigo con la receta.' });
      api.streams[0].next({ type: 'done' });
      api.streams[0].complete();
      await settle();

      expect(api.intents.length).toBe(2);
      expect(api.intents[1].options?.batchId).toBe('b-mid');
      expect(api.intents[1].options?.continuation).toBe('approved');
      expect(store.is_resuming()).toBeTrue();
      const msgs = store.active_conversation()!.messages;
      expect(msgs.some((m) => m.content === 'Aprueba la tarjeta y sigo con la receta.')).toBeTrue();
    });

    it("a card resolved while the person's message is still being sent never cancels that message (MAJOR-1)", async () => {
      await open('1');
      // Same tick: the person's intent is not created yet when the card settles.
      store.sendMessage('¿Ya quedó?');
      store.continueBatchDecision('b-poll', 'approved', 1);
      await settle();

      expect(api.intents.length).toBe(1);
      expect(api.intents[0].content).toBe('¿Ya quedó?');
      expect(api.streams.length).toBe(1);

      api.streams[0].next({ type: 'text', content: 'Sí, ya quedó.' });
      api.streams[0].next({ type: 'done' });
      api.streams[0].complete();
      await settle();
      expect(api.intents.length).toBe(2);
      expect(api.intents[1].options?.batchId).toBe('b-poll');
    });

    it('two cards decided during one continuation run one after the other, each once (MAJOR-1)', async () => {
      await open('1');
      store.continueBatchDecision('b-part-1', 'approved', 1);
      await settle();
      store.continueBatchDecision('b-part-2', 'rejected', 1);
      store.continueBatchDecision('b-part-2', 'rejected', 1);
      await settle();
      expect(api.intents.length).toBe(1);

      api.streams[0].next({ type: 'text', content: 'Parte 1 lista.' });
      api.streams[0].next({ type: 'done' });
      api.streams[0].complete();
      await settle();
      expect(api.intents.length).toBe(2);
      expect(api.intents[1].options?.batchId).toBe('b-part-2');
      expect(api.intents[1].options?.continuation).toBe('rejected');

      api.streams[1].next({ type: 'text', content: 'No apliqué la parte 2.' });
      api.streams[1].next({ type: 'done' });
      api.streams[1].complete();
      await settle();
      expect(api.intents.length).toBe(2);
    });

    it('reload while another turn still holds the batch: shows Vex working, asks again and resumes once it is free (BLOCKER-1)', async () => {
      api.rows[0].pending_batch_continuation = {
        batch_id: 'b-cut',
        continuation: 'approved',
        in_flight: true,
      };
      await open('1');
      expect(api.intents.length).toBe(0);
      expect(store.is_agent_typing()).toBeTrue();
      expect(store.is_resuming()).toBeTrue();
      const waiting = store.active_conversation()!.messages;
      expect(waiting[waiting.length - 1].streaming).toBeTrue();

      // Still held at the first read: keeps waiting.
      const reads = api.detailCalls.length;
      jasmine.clock().tick(1500);
      await settle();
      expect(api.detailCalls.length).toBe(reads + 1);
      expect(api.intents.length).toBe(0);

      // The cut turn released the batch: the next read resumes it.
      api.rows[0].pending_batch_continuation = {
        batch_id: 'b-cut',
        continuation: 'approved',
      };
      jasmine.clock().tick(2500);
      await settle();
      expect(api.intents.length).toBe(1);
      expect(api.intents[0].options?.batchId).toBe('b-cut');
      const msgs = store.active_conversation()!.messages;
      expect(msgs.filter((m) => m.role === 'agent' && m.streaming).length).toBe(1);
    });

    it('reload while another tab answers the batch: shows that answer and does not resume twice (BLOCKER-1)', async () => {
      api.rows[0].pending_batch_continuation = {
        batch_id: 'b-tab',
        continuation: 'approved',
        in_flight: true,
      };
      await open('1');
      expect(store.is_resuming()).toBeTrue();

      api.rows[0].pending_batch_continuation = null;
      api.rows[0].messages = [
        ...(api.rows[0].messages ?? []),
        message(13, 'assistant', 'Listo, ahora te propongo la receta.'),
      ];
      jasmine.clock().tick(1500);
      await settle();

      expect(api.intents.length).toBe(0);
      expect(store.is_agent_typing()).toBeFalse();
      expect(store.is_resuming()).toBeFalse();
      const msgs = store.active_conversation()!.messages;
      expect(msgs[msgs.length - 1].content).toBe('Listo, ahora te propongo la receta.');
      expect(msgs.some((m) => m.streaming)).toBeFalse();
    });

    it('writing while waiting for a held batch stops the wait and sends the message', async () => {
      api.rows[0].pending_batch_continuation = {
        batch_id: 'b-wait',
        continuation: 'approved',
        in_flight: true,
      };
      await open('1');
      store.sendMessage('Mientras tanto, ¿cuánto vendí hoy?');
      await settle();
      expect(api.intents.length).toBe(1);
      expect(api.intents[0].content).toBe('Mientras tanto, ¿cuánto vendí hoy?');

      const reads = api.detailCalls.length;
      jasmine.clock().tick(20_000);
      await settle();
      expect(api.detailCalls.length).toBe(reads);
    });
  });

  describe('QUI-1298: voz de lectura, respaldo único y acuses (M1 + m1)', () => {
    it('en automático con cupo agotado, «Escuchar» avisa una sola vez con el motivo del cupo', async () => {
      await open('1');
      panelVoice.setMode('auto');
      const quotaError = new HttpErrorResponse({
        status: 429,
        error: {
          error_code: 'voice_quota_exhausted',
          message: 'Se acabó la lectura en voz de este mes',
        },
      });
      api.synthesizeSpeech.and.returnValue(throwError(() => quotaError));

      const msg1 = store.active_conversation()!.messages[1];
      store.toggleListenMessage(msg1);
      await settle();

      store.toggleListenMessage({
        id: 'm-second',
        role: 'agent',
        content: 'Segundo mensaje de prueba.',
        created_at: new Date(),
      });
      await settle();

      expect(device_spoken).toEqual([
        'Vendiste 42 pedidos.',
        'Segundo mensaje de prueba.',
      ]);
      expect(toast_info).toEqual([
        'Se acabó la lectura en voz de este mes. Leyendo con la voz del dispositivo.',
      ]);
    });

    it('en modo «Voz de este equipo», acceptRealtimeVoiceReceipt lee el acuse con speakWithDevice', async () => {
      await open('1');
      panelVoice.setMode('device');

      store.acceptRealtimeVoiceReceipt({
        context: {
          conversation_id: 1,
          agent_key: 'vex',
          channel: 'realtime',
        },
        confirmationToken: 'tok-rt',
        receipt: {
          tool: 'update_product_price',
          output: '{}',
          summary: 'Subí el precio del café a $5.000.',
        },
      });

      expect(spoken_streams).toEqual([]);
      expect(device_spoken).toEqual(['Subí el precio del café a $5.000.']);
    });
  });
});

/** Vex is full screen, outside the panel header: nobody else starts the service. */
describe('VexChatStore with the real turn activity', () => {
  it('marks the chat left behind, announces it and stops asking when Vex closes', async () => {
    jasmine.clock().install();
    try {
      const api = new FakeVexApi();
      api.rows = [conversation(1, 'Ventas', []), conversation(2, 'Stock', [])];
      const show = jasmine.createSpy('show');
      TestBed.configureTestingModule({
        providers: [
          provideZonelessChangeDetection(),
          provideHttpClient(),
          provideHttpClientTesting(),
          VexChatStore,
          { provide: VexApiService, useValue: api },
          {
            provide: VexiVoicePipelineService,
            useValue: { interrupt: () => undefined },
          },
          {
            provide: VexiVoiceSafetyService,
            useValue: { invalidate: () => undefined },
          },
          { provide: VexiApiService, useValue: {} },
          { provide: ToastService, useValue: { show } },
        ],
      });
      const http = TestBed.inject(HttpTestingController);
      const store = TestBed.inject(VexChatStore);
      const activity = TestBed.inject(VexTurnActivityService);
      const asked = () => http.match((r) => r.url.endsWith('/ai-chat/turns'));
      const answer = async (status: string) => {
        const requests = asked().filter((request) => !request.cancelled);
        expect(requests.length).toBeGreaterThan(0);
        requests.at(-1)!.flush({
          data: [{ conversation_id: 1, title: 'Ventas', stream_id: 's', status }],
        });
        await settle();
      };
      await settle();
      store.selectConversation('1');
      await settle();
      store.sendMessage('Revisa mis ventas');
      await settle();
      store.selectConversation('2');
      TestBed.tick();
      await answer('running');
      expect(activity.statusOf(1)).toBe('running');

      jasmine.clock().tick(5_000);
      await answer('needs_approval');
      expect(activity.statusOf(1)).toBe('needs_approval');
      expect(show).toHaveBeenCalledTimes(1);
      expect(show.calls.mostRecent().args[0].title).toBe(
        'Vex necesita tu aprobación',
      );

      TestBed.resetTestingModule();
      expect(activity.label()).toBeNull();
    } finally {
      jasmine.clock().uninstall();
    }
  });
});
