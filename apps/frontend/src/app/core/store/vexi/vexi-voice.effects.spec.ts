import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideMockActions } from '@ngrx/effects/testing';
import { provideMockStore, MockStore } from '@ngrx/store/testing';
import { Observable, Subject, firstValueFrom, of } from 'rxjs';
import type { Action } from '@ngrx/store';
import { AuthFacade } from '../auth/auth.facade';
import { PanelVoicePreferencesService } from '../../services/panel-voice-preferences.service';
import {
  VexiApiService,
  type VexiStreamChunk,
} from '../../services/vexi-api.service';
import { VexiRealtimeService } from '../../services/vexi-realtime.service';
import { VexiUiCommandService } from '../../services/vexi-ui-command.service';
import { VexiUiContextService } from '../../services/vexi-ui-context.service';
import { VexiVoicePipelineService } from '../../services/vexi-voice-pipeline.service';
import { VexiVoiceSafetyService } from '../../services/vexi-voice-safety.service';
import * as VexiActions from './vexi.actions';
import { VexiEffects } from './vexi.effects';
import * as VexiSelectors from './vexi.selectors';

describe('VexiEffects — modo voz (QUI-1298 M1 + m6)', () => {
  let effects: VexiEffects;
  let actions$: Subject<Action>;
  let store: MockStore;
  let panelVoice: PanelVoicePreferencesService;
  let chatApi: {
    applyConfirmation: jasmine.Spy;
    applyDisplayedVoiceProposal: jasmine.Spy;
    createStreamIntent: jasmine.Spy;
    streamTurn: jasmine.Spy;
  };
  let voice: {
    startTurn: jasmine.Spy;
    enqueue: jasmine.Spy;
    finishTurn: jasmine.Spy;
    notice: jasmine.Spy;
    speakWithDevice: jasmine.Spy;
    interrupt: jasmine.Spy;
  };

  const clearKeys = () => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(PanelVoicePreferencesService.STORAGE_PREFIX)) {
        localStorage.removeItem(key);
      }
    }
  };

  beforeEach(() => {
    clearKeys();
    actions$ = new Subject<Action>();
    chatApi = {
      applyConfirmation: jasmine.createSpy('applyConfirmation').and.returnValue(
        of({
          tool: 'update_product_price',
          output: '{}',
          summary: 'Subí el precio del café a $5.000.',
        }),
      ),
      applyDisplayedVoiceProposal: jasmine
        .createSpy('applyDisplayedVoiceProposal')
        .and.returnValue(
          of({
            tool: 'update_product_price',
            output: '{}',
            summary: 'Subí el precio del café a $5.000.',
          }),
        ),
      createStreamIntent: jasmine
        .createSpy('createStreamIntent')
        .and.returnValue(of('stream-1')),
      streamTurn: jasmine.createSpy('streamTurn'),
    };
    voice = {
      startTurn: jasmine.createSpy('startTurn'),
      enqueue: jasmine.createSpy('enqueue'),
      finishTurn: jasmine.createSpy('finishTurn'),
      notice: jasmine.createSpy('notice'),
      speakWithDevice: jasmine
        .createSpy('speakWithDevice')
        .and.resolveTo({ ok: true }),
      interrupt: jasmine.createSpy('interrupt'),
    };

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        VexiEffects,
        provideMockActions(() => actions$ as Observable<Action>),
        provideMockStore({
          selectors: [
            {
              selector: VexiSelectors.selectPendingProposal,
              value: {
                tool: 'update_product_price',
                arguments: { id: 1, price: 5000 },
                confirmationToken: 'tok-1',
                applying: false,
              },
            },
            {
              selector: VexiSelectors.selectActiveConversationId,
              value: 42,
            },
          ],
        }),
        { provide: AuthFacade, useValue: { user: signal({ id: 9 }) } },
        { provide: VexiApiService, useValue: chatApi },
        { provide: VexiVoicePipelineService, useValue: voice },
        { provide: VexiUiContextService, useValue: { build: () => ({}) } },
        {
          provide: VexiUiCommandService,
          useValue: { handles: () => false, execute: async () => '' },
        },
        {
          provide: VexiVoiceSafetyService,
          useValue: { invalidate: () => undefined },
        },
        { provide: VexiRealtimeService, useValue: {} },
        PanelVoicePreferencesService,
      ],
    });

    effects = TestBed.inject(VexiEffects);
    store = TestBed.inject(MockStore);
    panelVoice = TestBed.inject(PanelVoicePreferencesService);
  });

  afterEach(() => {
    clearKeys();
  });

  it('M1: en modo «Voz de este equipo», confirmProposal$ nunca envía speak=true al servidor', async () => {
    panelVoice.setMode('device');

    const resultPromise = firstValueFrom(effects.confirmProposal$);
    actions$.next(VexiActions.confirmProposal({ speak: true }));
    const result = await resultPromise;

    expect(chatApi.applyConfirmation).toHaveBeenCalledWith(
      'update_product_price',
      { id: 1, price: 5000 },
      'tok-1',
      42,
      false,
    );
    expect(result.type).toBe(VexiActions.confirmProposalSuccess.type);
    expect((result as ReturnType<typeof VexiActions.confirmProposalSuccess>).speak).toBeTrue();
  });

  it('M1: en modo «Voz de este equipo», applyDisplayedVoiceProposal tampoco recibe speak=true', async () => {
    panelVoice.setMode('device');
    store.overrideSelector(VexiSelectors.selectPendingProposal, {
      tool: 'update_product_price',
      arguments: { id: 1, price: 5000 },
      confirmationToken: 'tok-2',
      applying: false,
      voiceContext: {
        conversation_id: 42,
        agent_key: 'vexi',
        channel: 'realtime',
        session_id: 's1',
        proposal_id: 'p1',
      },
    });
    store.refreshState();

    const resultPromise = firstValueFrom(effects.confirmProposal$);
    actions$.next(VexiActions.confirmProposal({ speak: true }));
    await resultPromise;

    expect(chatApi.applyDisplayedVoiceProposal).toHaveBeenCalledWith(
      jasmine.objectContaining({ session_id: 's1', proposal_id: 'p1' }),
      false,
    );
  });

  it('M1: confirmProposalAudio$ lee el acuse con speakWithDevice en modo «Voz de este equipo»', () => {
    panelVoice.setMode('device');
    const sub = effects.confirmProposalAudio$.subscribe();

    actions$.next(
      VexiActions.confirmProposalSuccess({
        tool: 'update_product_price',
        output: '{}',
        summary: 'Subí el precio del café a $5.000.',
        receiptApplied: true,
        speak: true,
      }),
    );

    expect(voice.speakWithDevice).toHaveBeenCalledTimes(1);
    expect(voice.speakWithDevice.calls.mostRecent().args[1]).toBe(
      'Subí el precio del café a $5.000.',
    );
    expect(voice.enqueue).not.toHaveBeenCalled();
    sub.unsubscribe();
  });

  it('M1: en modo automático, si el servidor no devolvió audio por cupo agotado, lee con speakWithDevice y avisa una sola vez', () => {
    panelVoice.setMode('auto');
    const sub = effects.confirmProposalAudio$.subscribe();

    actions$.next(
      VexiActions.confirmProposalSuccess({
        tool: 'update_product_price',
        output: '{}',
        summary: 'Cambio 1.',
        voiceNotice: 'Se acabó la lectura en voz de este mes',
        receiptApplied: true,
        speak: true,
      }),
    );
    actions$.next(
      VexiActions.confirmProposalSuccess({
        tool: 'update_product_price',
        output: '{}',
        summary: 'Cambio 2.',
        voiceNotice: 'Se acabó la lectura en voz de este mes',
        receiptApplied: true,
        speak: true,
      }),
    );

    expect(voice.speakWithDevice).toHaveBeenCalledTimes(2);
    expect(voice.notice).toHaveBeenCalledTimes(1);
    expect(voice.notice).toHaveBeenCalledWith(
      'Se acabó la lectura en voz de este mes. Leyendo con la voz del dispositivo.',
    );
    expect(panelVoice.activeSource()).toBe('device');
    sub.unsubscribe();
  });

  it('m6: sendMessage$ en modo «Voz de este equipo» no envía speak=true en stream-intent y lee el turno al cerrar', () => {
    panelVoice.setMode('device');
    const chunks$ = new Subject<VexiStreamChunk>();
    chatApi.streamTurn.and.returnValue(chunks$.asObservable());

    const sub = effects.sendMessage$.subscribe();
    actions$.next(
      VexiActions.sendMessage({
        conversationId: 42,
        content: '¿Cuánto vendimos hoy?',
        speak: true,
      }),
    );

    expect(chatApi.createStreamIntent).toHaveBeenCalledWith(
      42,
      '¿Cuánto vendimos hoy?',
      jasmine.any(Object),
      undefined,
      false,
      undefined,
      undefined,
    );

    chunks$.next({ type: 'text', content: 'Hoy vendimos diez pedidos.' });
    chunks$.next({ type: 'done' });
    chunks$.complete();

    expect(voice.startTurn).not.toHaveBeenCalled();
    expect(voice.speakWithDevice).toHaveBeenCalledTimes(1);
    expect(voice.speakWithDevice.calls.mostRecent().args[1]).toBe(
      'Hoy vendimos diez pedidos.',
    );
    sub.unsubscribe();
  });

  it('m6: sendMessage$ en modo automático sin audio del servidor pasa a voz del equipo con aviso único entre turnos', () => {
    panelVoice.setMode('auto');
    const turn1$ = new Subject<VexiStreamChunk>();
    const turn2$ = new Subject<VexiStreamChunk>();
    chatApi.streamTurn.and.returnValues(
      turn1$.asObservable(),
      turn2$.asObservable(),
    );

    const sub = effects.sendMessage$.subscribe();
    actions$.next(
      VexiActions.sendMessage({
        conversationId: 42,
        content: 'Turno 1',
        speak: true,
      }),
    );
    turn1$.next({
      type: 'voice_notice',
      message: 'Se acabó la lectura en voz de este mes',
    });
    turn1$.next({ type: 'text', content: 'Respuesta uno.' });
    turn1$.next({ type: 'done' });
    turn1$.complete();

    actions$.next(
      VexiActions.sendMessage({
        conversationId: 42,
        content: 'Turno 2',
        speak: true,
      }),
    );
    turn2$.next({
      type: 'voice_notice',
      message: 'Se acabó la lectura en voz de este mes',
    });
    turn2$.next({ type: 'text', content: 'Respuesta dos.' });
    turn2$.next({ type: 'done' });
    turn2$.complete();

    expect(voice.speakWithDevice).toHaveBeenCalledTimes(2);
    expect(voice.notice).toHaveBeenCalledTimes(1);
    expect(voice.notice).toHaveBeenCalledWith(
      'Se acabó la lectura en voz de este mes. Leyendo con la voz del dispositivo.',
    );
    sub.unsubscribe();
  });
});
