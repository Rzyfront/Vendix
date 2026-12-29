import { Component, input, model, output, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { Subject, of, throwError } from 'rxjs';

import { VexiRealtimeService } from '../../../../../core/services/vexi-realtime.service';
import {
  SubscriptionAccessService,
  type AiPoolStatusView,
} from '../../../../../core/services/subscription-access.service';
import { VexiVoicePipelineService } from '../../../../../core/services/vexi-voice-pipeline.service';
import { PanelVoicePreferencesService } from '../../../../../core/services/panel-voice-preferences.service';
import { VexApiService } from '../../vex/services/vex-api.service';
import { AppMediaService } from '../services/app-media.service';
import { VexPanelPresenceService } from '../../../../../shared/components/vex-floating-avatar/vex-panel-presence.service';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { BuilderPreviewPaneComponent } from '../builder/builder-preview-pane.component';
import type { BuilderDevice } from '../builder/builder.types';
import type { StoreAppDetail } from '../interfaces/store-app.interface';
import { StoreAppsService } from '../services/store-apps.service';
import {
  VexDesignChatService,
  VexDesignStreamChunk,
} from '../services/vex-design-chat.service';
import { APP_PAGE_SCHEMA_VERSION, AppPageDocument } from '../templates';
import { AppPageBuilderPageComponent } from './app-page-builder-page.component';
import type { AppPageBuilderAdapter } from './page-builder.types';
import { PRODUCT_PAGE_BUILDER_CATALOG } from './product-page/product-page-builder';
import { STORE_HOME_BUILDER_CATALOG } from './store-home/store-home-builder';
import {
  VexDesignApplyEvent,
  VexDesignChatPanelComponent,
  VexDesignDiscardEvent,
  VexDesignPreviewEvent,
} from './vex-design-chat-panel.component';

function baseDraft(): AppPageDocument {
  return {
    schema_version: APP_PAGE_SCHEMA_VERSION,
    hero: { title: 'Portada inicial', variant: 'centered' },
    blocks: [
      { id: 'benefits', type: 'benefits', enabled: true, props: { title: 'Beneficios' } },
    ],
  };
}

function darkHeroDraft(): AppPageDocument {
  return {
    schema_version: APP_PAGE_SCHEMA_VERSION,
    theme: { surface_color: '#0F172A', text_color: '#F1F5F9' },
    hero: {
      title: 'Portada inicial',
      variant: 'background',
      background_image_url: 'https://api.vendix.online/api/public/apps/media/11111111-1111-4111-8111-111111111111',
    },
    blocks: [
      { id: 'benefits', type: 'benefits', enabled: true, props: { title: 'Beneficios' } },
    ],
  };
}

function createPipelineStub() {
  return {
    recording: signal(false),
    state: signal<string>('idle'),
    errorMessage: signal<string | null>(null),
    activeTurnId: signal<string | null>(null),
    startRecording: jasmine.createSpy('startRecording').and.resolveTo(true),
    stopRecording: jasmine.createSpy('stopRecording').and.resolveTo('Pon la portada oscura'),
    cancelRecording: jasmine.createSpy('cancelRecording'),
    primeAudio: jasmine.createSpy('primeAudio'),
    interrupt: jasmine.createSpy('interrupt'),
    startTurn: jasmine.createSpy('startTurn'),
    enqueue: jasmine.createSpy('enqueue'),
    finishTurn: jasmine.createSpy('finishTurn'),
    speakWithDevice: jasmine.createSpy('speakWithDevice').and.resolveTo({ ok: true }),
  };
}

const tick = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

describe('VexDesignChatPanelComponent (F4)', () => {
  let fixture: ComponentFixture<VexDesignChatPanelComponent>;
  let chatService: jasmine.SpyObj<VexDesignChatService>;
  let stream$: Subject<VexDesignStreamChunk>;
  let applied: VexDesignApplyEvent[];
  let discarded: VexDesignDiscardEvent[];
  let closedCount: number;
  let pipeline: ReturnType<typeof createPipelineStub>;
  let vexApi: { synthesizeSpeech: jasmine.Spy };
  let appMedia: { upload: jasmine.Spy };

  beforeEach(async () => {
    stream$ = new Subject<VexDesignStreamChunk>();
    applied = [];
    discarded = [];
    closedCount = 0;

    chatService = jasmine.createSpyObj('VexDesignChatService', [
      'createStreamIntent',
      'streamDesign',
      'discardLast',
      'resetConversation',
      'confirmStoreLogo',
    ]);
    chatService.createStreamIntent.and.returnValue(
      of({
        conversation_id: 77,
        stream_id: 'stream-1',
        draft: baseDraft(),
        history_depth: 0,
        can_discard: false,
      }),
    );
    chatService.streamDesign.and.returnValue(stream$.asObservable());
    chatService.discardLast.and.returnValue(
      of({
        ok: true,
        app_kind: 'product_page',
        document: baseDraft(),
        discarded_summary: 'Portada: fondo oscuro',
        touched_block_id: 'hero',
        history_depth: 0,
        can_discard: false,
      }),
    );
    chatService.resetConversation.and.returnValue(
      of({
        ok: true,
        app_kind: 'product_page',
        document: baseDraft(),
        history_depth: 0,
        can_discard: false,
      }),
    );

    pipeline = createPipelineStub();
    vexApi = {
      synthesizeSpeech: jasmine
        .createSpy('synthesizeSpeech')
        .and.returnValue(
          of({
            segments: [{ index: 0, audio_base64: 'QUJD', content_type: 'audio/mpeg' }],
            complete: true,
          }),
        ),
    };
    appMedia = {
      upload: jasmine.createSpy('upload').and.returnValue(of([{ id: 5 }, { id: 8 }])),
    };

    await TestBed.configureTestingModule({
      imports: [VexDesignChatPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: VexDesignChatService, useValue: chatService },
        { provide: VexiVoicePipelineService, useValue: pipeline },
        { provide: VexiRealtimeService, useValue: { voiceConsentEnabled: () => Promise.resolve(true) } },
        { provide: VexApiService, useValue: vexApi },
        { provide: AppMediaService, useValue: appMedia },
      ],
    }).compileComponents();
    // La Voz de Vendix se activa a mano (QUI-1466); aquí ya está activada.
    TestBed.inject(PanelVoicePreferencesService).setMode('vendix');

    fixture = TestBed.createComponent(VexDesignChatPanelComponent) as ComponentFixture<VexDesignChatPanelComponent>;
    fixture.componentRef.setInput('kind', 'product_page');
    fixture.componentRef.setInput('draft', baseDraft());
    fixture.componentRef.setInput('open', true);
    fixture.componentInstance.applyDraft.subscribe((e) => applied.push(e));
    fixture.componentInstance.discardDraft.subscribe((e) => discarded.push(e));
    fixture.componentInstance.close.subscribe(() => (closedCount += 1));
    fixture.detectChanges();
  });

  const el = () => fixture.nativeElement as HTMLElement;

  it('oculta el botón flotante de Vex mientras está abierto y lo vuelve a mostrar al cerrarse', () => {
    const presence = TestBed.inject(VexPanelPresenceService);
    expect(presence.anyOpen()).toBeTrue();

    fixture.componentRef.setInput('open', false);
    fixture.detectChanges();
    expect(presence.anyOpen()).toBeFalse();

    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();
    expect(presence.anyOpen()).toBeTrue();

    fixture.destroy();
    expect(presence.anyOpen()).toBeFalse();
  });

  it('muestra estado vacío con sugerencias y permite enviar un pedido', () => {
    expect(el().querySelector('[data-testid="vex-design-empty"]')).toBeTruthy();

    fixture.componentInstance.promptText.set('Pon el hero con la foto de la galería y fondo oscuro');
    fixture.detectChanges();
    fixture.componentInstance.sendPrompt(fixture.componentInstance.promptText());
    fixture.detectChanges();

    expect(chatService.createStreamIntent).toHaveBeenCalledWith(
      'product_page',
      jasmine.objectContaining({
        content: 'Pon el hero con la foto de la galería y fondo oscuro',
      }),
    );
    expect(el().querySelector('[data-testid="vex-design-loading"]')).toBeTruthy();
    expect(el().querySelector('[data-testid="vex-design-stop"]')).toBeTruthy();
  });

  it('muestra resumen, Aplicar y Descartar al recibir cambios y emite eventos', () => {
    fixture.componentInstance.sendPrompt('Pon el hero con foto y fondo oscuro');
    fixture.detectChanges();

    stream$.next({
      type: 'design_draft',
      app_kind: 'product_page',
      op: 'set_theme',
      document: darkHeroDraft(),
      summary: 'Portada: fondo oscuro',
      touched_block_id: 'hero',
      history_depth: 1,
      can_discard: true,
    });
    stream$.next({
      type: 'design_draft',
      app_kind: 'product_page',
      op: 'set_block_media',
      document: darkHeroDraft(),
      summary: 'imagen de la galería',
      touched_block_id: 'hero',
      history_depth: 2,
      can_discard: true,
    });
    stream$.next({ type: 'text', content: 'Listo, actualicé la portada.' });
    stream$.next({ type: 'done' });
    stream$.complete();
    fixture.detectChanges();

    const summary = el().querySelector('[data-testid="vex-design-proposal-summary"]')?.textContent?.trim();
    expect(summary).toBe('Portada: fondo oscuro; imagen de la galería');

    // Aplicar
    const applyBtn = el().querySelector('[data-testid="vex-design-apply"]') as HTMLButtonElement;
    expect(applyBtn).toBeTruthy();
    applyBtn.click();
    fixture.detectChanges();

    expect(applied.length).toBe(1);
    expect(applied[0].touchedBlockId).toBe('hero');
    expect(applied[0].document.theme?.surface_color).toBe('#0F172A');

    // Descartar
    const discardBtn = el().querySelector('[data-testid="vex-design-discard"]') as HTMLButtonElement;
    discardBtn.click();
    fixture.detectChanges();

    expect(chatService.discardLast).toHaveBeenCalledWith('product_page', 77);
    expect(discarded.length).toBe(1);
    expect(discarded[0].document.theme).toBeUndefined();
  });

  it('detiene el stream activo con el botón Detener y maneja errores con Reintentar', () => {
    fixture.componentInstance.sendPrompt('Cambia el estilo');
    fixture.detectChanges();
    expect(fixture.componentInstance.streaming()).toBe(true);

    (el().querySelector('[data-testid="vex-design-stop"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(fixture.componentInstance.streaming()).toBe(false);
    expect(el().querySelector('[data-testid="vex-design-live-status"]')?.textContent).toContain('detenida');

    // Error al crear intent
    chatService.createStreamIntent.and.returnValue(throwError(() => new Error('Sin conexión')));
    fixture.componentInstance.sendPrompt('Otro cambio');
    fixture.detectChanges();

    expect(el().querySelector('[data-testid="vex-design-error"]')).toBeTruthy();
    expect(el().querySelector('[data-testid="vex-design-retry"]')).toBeTruthy();
  });

  it('cierra el panel con la tecla Escape sin bloquear el editor', () => {
    fixture.debugElement.triggerEventHandler('keydown.escape', new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    expect(closedCount).toBe(1);
  });

  it('descartar una propuesta pendiente la marca descartada sin emitir discardDraft ni tocar el borrador', () => {
    fixture.componentInstance.sendPrompt('Propuesta sin aplicar');
    fixture.detectChanges();

    stream$.next({
      type: 'design_draft',
      app_kind: 'product_page',
      op: 'set_theme',
      document: darkHeroDraft(),
      summary: 'Portada: fondo oscuro',
      touched_block_id: 'hero',
      history_depth: 1,
      can_discard: true,
    });
    stream$.next({ type: 'done' });
    stream$.complete();
    fixture.detectChanges();

    // Sin pulsar «Aplicar», la propuesta sigue `pending`.
    const proposalCard = el().querySelector('[data-testid="vex-design-proposal"]');
    expect(proposalCard?.getAttribute('data-status')).toBe('pending');

    const discardBtn = el().querySelector('[data-testid="vex-design-discard"]') as HTMLButtonElement;
    discardBtn.click();
    fixture.detectChanges();

    expect(discarded.length).toBe(0);
    expect(proposalCard?.getAttribute('data-status')).toBe('discarded');
    expect(chatService.discardLast).toHaveBeenCalledWith('product_page', 77);
  });

  it('impide descartar una propuesta aplicada anterior cuando existe otra aplicada más reciente', () => {
    // Turno 1 -> aplicar
    fixture.componentInstance.sendPrompt('Primer cambio');
    fixture.detectChanges();
    stream$.next({
      type: 'design_draft',
      app_kind: 'product_page',
      op: 'set_theme',
      document: darkHeroDraft(),
      summary: 'Cambio 1',
      touched_block_id: 'hero',
      history_depth: 1,
      can_discard: true,
    });
    stream$.next({ type: 'done' });
    stream$.complete();
    fixture.detectChanges();

    const applyButtons1 = el().querySelectorAll('[data-testid="vex-design-apply"]');
    (applyButtons1[0] as HTMLButtonElement).click();
    fixture.componentRef.setInput('draft', darkHeroDraft());
    fixture.detectChanges();

    // Turno 2 -> aplicar
    const stream2$ = new Subject<VexDesignStreamChunk>();
    chatService.streamDesign.and.returnValue(stream2$.asObservable());
    const secondDraft: AppPageDocument = {
      ...darkHeroDraft(),
      hero: { ...darkHeroDraft().hero, title: 'Segundo título' },
    };

    fixture.componentInstance.sendPrompt('Segundo cambio');
    fixture.detectChanges();
    stream2$.next({
      type: 'design_draft',
      app_kind: 'product_page',
      op: 'set_block_prop',
      document: secondDraft,
      summary: 'Cambio 2',
      touched_block_id: 'hero',
      history_depth: 2,
      can_discard: true,
    });
    stream2$.next({ type: 'done' });
    stream2$.complete();
    fixture.detectChanges();

    const applyButtons2 = el().querySelectorAll('[data-testid="vex-design-apply"]');
    (applyButtons2[0] as HTMLButtonElement).click();
    fixture.componentRef.setInput('draft', secondDraft);
    fixture.detectChanges();

    // La propuesta 1 ya no puede descartarse mientras la propuesta 2 siga aplicada.
    const discardButtons = el().querySelectorAll('[data-testid="vex-design-discard"]');
    expect(discardButtons.length).toBe(2);
    expect((discardButtons[0] as HTMLButtonElement).disabled).toBe(true);
    expect((discardButtons[1] as HTMLButtonElement).disabled).toBe(false);

    // Incluso llamando el método directamente, no revierte la propuesta 1.
    const firstMsgId = fixture.componentInstance.messages().find((m) => m.proposal)?.id!;
    fixture.componentInstance.discardProposal(firstMsgId);
    expect(discarded.length).toBe(0);

    // Al descartar la propuesta 2, restaura el estado previo al turno 2 (`darkHeroDraft`)
    // y vuelve a habilitar el descarte de la propuesta 1.
    (discardButtons[1] as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(discarded.length).toBe(1);
    expect(discarded[0].document.hero?.title).toBe('Portada inicial');
    expect((el().querySelectorAll('[data-testid="vex-design-discard"]')[0] as HTMLButtonElement).disabled).toBe(false);
  });

  it('no ofrece aplicar una propuesta que el borrador ya dejó atras', () => {
    fixture.componentInstance.sendPrompt('Cambia el tema');
    fixture.detectChanges();
    stream$.next({
      type: 'design_draft',
      app_kind: 'product_page',
      op: 'set_theme',
      document: darkHeroDraft(),
      summary: 'Cambio 1',
      touched_block_id: 'hero',
      history_depth: 1,
      can_discard: true,
    });
    stream$.next({ type: 'done' });
    stream$.complete();
    fixture.detectChanges();

    expect(el().querySelector('[data-testid="vex-design-apply"]')).not.toBeNull();

    // Una edición manual del borrador deja la propuesta sin efecto posible:
    // aplicarla reemplazaría lo que el dueño acaba de cambiar.
    fixture.componentRef.setInput('draft', {
      ...baseDraft(),
      hero: { ...baseDraft().hero, title: 'Editado a mano' },
    } as AppPageDocument);
    fixture.detectChanges();

    expect(el().querySelector('[data-testid="vex-design-apply"]')).toBeNull();
    expect(el().querySelector('[data-testid="vex-design-stale"]')).not.toBeNull();
  });

  describe('logo de la tienda en línea (QUI-1091)', () => {
    const propose = () => {
      fixture.componentInstance.sendPrompt('Usa esta foto como logo de la tienda');
      stream$.next({
        type: 'design_store_logo_proposal',
        proposal_id: 'p-1',
        media_id: 31,
        summary: 'Cambiar el logo de la tienda en línea por la imagen #31',
        preview_url: 'https://api.vendix.online/api/public/apps/media/t',
      });
      stream$.next({ type: 'text', content: 'Te dejé el cambio para que lo confirmes.' });
      stream$.next({ type: 'done' });
      fixture.detectChanges();
    };
    const card = () => el().querySelector('[data-testid="vex-design-store-logo"]');

    it('muestra la propuesta y no aplica nada hasta confirmar', () => {
      propose();
      expect(card()?.getAttribute('data-status')).toBe('pending');
      expect(card()?.textContent).toContain('imagen #31');
      expect(chatService.confirmStoreLogo).not.toHaveBeenCalled();
      expect(applied.length).toBe(0);
    });

    it('«Confirmar» aplica el logo con la propuesta de esta conversación', () => {
      chatService.confirmStoreLogo.and.returnValue(of({ ok: true, media_id: 31, summary: 'ok' }));
      propose();
      (el().querySelector('[data-testid="vex-design-store-logo-confirm"]') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(chatService.confirmStoreLogo).toHaveBeenCalledOnceWith('product_page', 77, 'p-1');
      expect(card()?.getAttribute('data-status')).toBe('applied');
    });

    it('«Descartar» no llama al servidor; un error al confirmar deja la propuesta pendiente', () => {
      chatService.confirmStoreLogo.and.returnValue(throwError(() => new Error('boom')));
      propose();
      (el().querySelector('[data-testid="vex-design-store-logo-confirm"]') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(card()?.getAttribute('data-status')).toBe('pending');
      expect(fixture.componentInstance.errorMessage()).toBeTruthy();

      chatService.confirmStoreLogo.calls.reset();
      (el().querySelector('[data-testid="vex-design-store-logo-dismiss"]') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(card()?.getAttribute('data-status')).toBe('dismissed');
      expect(chatService.confirmStoreLogo).not.toHaveBeenCalled();
    });
  });

  describe('voz (S6)', () => {
    const mic = () => el().querySelector('[data-testid="vex-design-mic"]') as HTMLButtonElement | null;

    beforeEach(async () => {
      await tick();
      fixture.detectChanges();
    });

    it('muestra el micrófono solo con consentimiento de voz y con aria-label', () => {
      expect(mic()).not.toBeNull();
      expect(mic()!.getAttribute('aria-label')).toBe('Mantén presionado para dictar');
    });

    it('mantener y soltar dicta con el pipeline y envía el texto por sendPrompt', async () => {
      mic()!.dispatchEvent(new Event('pointerdown', { cancelable: true }));
      await tick();
      expect(pipeline.startRecording).toHaveBeenCalled();

      mic()!.dispatchEvent(new Event('pointerup', { cancelable: true }));
      await tick();
      expect(pipeline.stopRecording).toHaveBeenCalled();
      expect(chatService.createStreamIntent).toHaveBeenCalledWith(
        'product_page',
        jasmine.objectContaining({ content: 'Pon la portada oscura' }),
      );
    });

    it('si la persona suelta antes de que abra el micrófono, cancela la grabación', async () => {
      let resolveStart!: (v: boolean) => void;
      pipeline.startRecording.and.returnValue(new Promise<boolean>((r) => (resolveStart = r)));
      mic()!.dispatchEvent(new Event('pointerdown', { cancelable: true }));
      mic()!.dispatchEvent(new Event('pointerup', { cancelable: true }));
      resolveStart(true);
      await tick();
      expect(pipeline.cancelRecording).toHaveBeenCalled();
    });

    it('no muestra errores de voz de otra superficie (Vex principal, Vexi)', async () => {
      pipeline.errorMessage.set('Error del Vex principal');
      await tick();
      fixture.detectChanges();
      expect(el().querySelector('[data-testid="vex-design-voice-notice"]')).toBeNull();
    });

    it('muestra el error del pipeline cuando este chat dicta', async () => {
      mic()!.dispatchEvent(new Event('pointerdown', { cancelable: true }));
      await tick();
      pipeline.errorMessage.set('No tengo permiso para usar el micrófono.');
      await tick();
      fixture.detectChanges();
      expect(el().querySelector('[data-testid="vex-design-voice-notice"]')?.textContent).toContain(
        'No tengo permiso',
      );
    });

    it('«Escuchar» sintetiza el mensaje y lo reproduce; solo uno a la vez', async () => {
      pipeline.activeTurnId.set('vex-main-turn-1');
      fixture.componentInstance.sendPrompt('Hola');
      stream$.next({ type: 'text', content: 'Listo, cambié la portada.' });
      stream$.next({ type: 'done' });
      stream$.complete();
      fixture.detectChanges();

      const listen = el().querySelector('[data-testid="vex-design-listen"]') as HTMLButtonElement;
      expect(listen).not.toBeNull();
      listen.click();
      await tick();

      expect(vexApi.synthesizeSpeech).toHaveBeenCalledWith('Listo, cambié la portada.');
      expect(pipeline.startTurn).toHaveBeenCalledTimes(1);
      expect(pipeline.enqueue).toHaveBeenCalledTimes(1);
      expect(pipeline.finishTurn).toHaveBeenCalledTimes(1);
      // El audio de otra superficie (Vex principal) no se corta desde aquí.
      expect(pipeline.interrupt).not.toHaveBeenCalled();

      // Con el mensaje hablando, el mismo botón detiene.
      const turnId = pipeline.startTurn.calls.mostRecent().args[0] as string;
      pipeline.activeTurnId.set(turnId);
      fixture.detectChanges();
      const stopBtn = el().querySelector('[data-testid="vex-design-listen"]') as HTMLButtonElement;
      expect(stopBtn.textContent).toContain('Detener');
      pipeline.interrupt.calls.reset();
      stopBtn.click();
      expect(pipeline.interrupt).toHaveBeenCalled();
      expect(vexApi.synthesizeSpeech).toHaveBeenCalledTimes(1);
    });

    it('al destruir el panel cancela la grabación y detiene su lectura', () => {
      pipeline.cancelRecording.calls.reset();
      pipeline.interrupt.calls.reset();
      pipeline.activeTurnId.set('vex-design-msg:m1:1');
      fixture.destroy();
      expect(pipeline.cancelRecording).toHaveBeenCalled();
      expect(pipeline.interrupt).toHaveBeenCalled();
    });

    it('al destruir el panel no corta el audio del Vex principal', () => {
      pipeline.interrupt.calls.reset();
      pipeline.activeTurnId.set('vex-main-turn-1');
      fixture.destroy();
      expect(pipeline.interrupt).not.toHaveBeenCalled();
    });

    it('QUI-1298 (M2): con «Voz de este equipo», «Escuchar» lee localmente sin llamar a synthesizeSpeech', async () => {
      const panelVoice = TestBed.inject(PanelVoicePreferencesService);
      panelVoice.setMode('device');
      vexApi.synthesizeSpeech.calls.reset();
      pipeline.speakWithDevice.calls.reset();

      fixture.componentInstance.sendPrompt('Hola');
      stream$.next({ type: 'text', content: 'Listo, cambié la portada.' });
      stream$.next({ type: 'done' });
      stream$.complete();
      fixture.detectChanges();

      const listen = el().querySelector('[data-testid="vex-design-listen"]') as HTMLButtonElement;
      listen.click();
      await tick();

      expect(vexApi.synthesizeSpeech).not.toHaveBeenCalled();
      expect(pipeline.speakWithDevice).toHaveBeenCalledTimes(1);
      expect(pipeline.speakWithDevice.calls.mostRecent().args[1]).toBe('Listo, cambié la portada.');
      panelVoice.setMode('vendix');
    });

    it('QUI-1298 (M2): en automático con cupo agotado, «Escuchar» pasa a la voz del equipo con aviso único', async () => {
      const panelVoice = TestBed.inject(PanelVoicePreferencesService);
      panelVoice.setMode('auto');
      pipeline.speakWithDevice.calls.reset();
      vexApi.synthesizeSpeech.and.returnValue(
        throwError(
          () =>
            new HttpErrorResponse({
              status: 429,
              error: {
                error_code: 'voice_quota_exhausted',
                message: 'Se acabó la lectura en voz de este mes',
              },
            }),
        ),
      );

      fixture.componentInstance.sendPrompt('Hola');
      stream$.next({ type: 'text', content: 'Portada lista.' });
      stream$.next({ type: 'done' });
      stream$.complete();
      fixture.detectChanges();

      const listen = el().querySelector('[data-testid="vex-design-listen"]') as HTMLButtonElement;
      listen.click();
      await tick();

      expect(pipeline.speakWithDevice).toHaveBeenCalledTimes(1);
      expect(panelVoice.activeSource()).toBe('device');
      expect(fixture.componentInstance.voiceNotice()).toBe(
        'Se acabó la lectura en voz de este mes. Leyendo con la voz del dispositivo.',
      );
      panelVoice.setMode('vendix');
    });

    it('QUI-1298 (M2): el botón de voz en cabecera abre el selector compartido de modo de voz', () => {
      expect(el().querySelector('[data-testid="vex-design-voice-settings"]')).toBeNull();
      const toggle = el().querySelector(
        '[data-testid="vex-design-voice-settings-toggle"]',
      ) as HTMLButtonElement;
      expect(toggle).not.toBeNull();
      toggle.click();
      fixture.detectChanges();
      expect(el().querySelector('[data-testid="vex-design-voice-settings"]')).not.toBeNull();
    });
  });

  describe('fotos (S8)', () => {
    const png = (name: string) => new File([new Uint8Array(10)], name, { type: 'image/png' });
    const attach = (...files: File[]) => {
      const input = el().querySelector('[data-testid="vex-design-photo-input"]') as HTMLInputElement;
      const dt = new DataTransfer();
      files.forEach((f) => dt.items.add(f));
      input.files = dt.files;
      input.dispatchEvent(new Event('change'));
      fixture.detectChanges();
    };

    it('adjunta fotos, muestra chips y permite quitarlas', () => {
      attach(png('a.png'), png('b.png'));
      expect(el().querySelectorAll('[data-testid="vex-design-photo-chip"]').length).toBe(2);
      (el().querySelector('[data-testid="vex-design-photo-remove"]') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(el().querySelectorAll('[data-testid="vex-design-photo-chip"]').length).toBe(1);
    });

    it('sube primero y luego llama a stream-intent con media_ids; usa el texto por defecto sin texto', () => {
      attach(png('a.png'), png('b.png'));
      fixture.componentInstance.sendPrompt('');
      fixture.detectChanges();

      expect(appMedia.upload).toHaveBeenCalledWith(jasmine.any(Array), 'product_page');
      expect((appMedia.upload.calls.mostRecent().args[0] as File[]).length).toBe(2);
      expect(chatService.createStreamIntent).toHaveBeenCalledWith(
        'product_page',
        jasmine.objectContaining({
          content: 'Usa estas fotos en la página',
          mediaIds: [5, 8],
        }),
      );
      const userMsg = el().querySelector('[data-testid="vex-design-msg-attachments"]');
      expect(userMsg?.textContent).toContain('2 fotos');
      expect(fixture.componentInstance.photos().length).toBe(0);
    });

    it('conserva texto con fotos y envía el texto escrito', () => {
      attach(png('a.png'));
      fixture.componentInstance.sendPrompt('Pon esta foto en la portada');
      expect(chatService.createStreamIntent).toHaveBeenCalledWith(
        'product_page',
        jasmine.objectContaining({ content: 'Pon esta foto en la portada', mediaIds: [5, 8] }),
      );
    });

    it('si la subida falla muestra el error, conserva texto y fotos y no llama a stream-intent', () => {
      appMedia.upload.and.returnValue(throwError(() => new Error('boom')));
      attach(png('a.png'));
      fixture.componentInstance.promptText.set('Pon esta foto');
      fixture.componentInstance.sendPrompt(fixture.componentInstance.promptText());
      fixture.detectChanges();

      expect(chatService.createStreamIntent).not.toHaveBeenCalled();
      expect(fixture.componentInstance.errorMessage()).toBeTruthy();
      expect(fixture.componentInstance.photos().length).toBe(1);
      expect(fixture.componentInstance.promptText()).toBe('Pon esta foto');
      expect(fixture.componentInstance.streaming()).toBeFalse();
      expect(fixture.componentInstance.uploading()).toBeFalse();
    });

    it('las vistas previas se revocan al quitar una foto y al destruir el panel', () => {
      const revoke = spyOn(URL, 'revokeObjectURL').and.callThrough();
      attach(png('a.png'), png('b.png'));
      const first = fixture.componentInstance.photoPreviews().map((p) => p.url);
      expect(first.length).toBe(2);
      fixture.componentInstance.removePhoto(0);
      expect(first.every((url) => revoke.calls.allArgs().some(([u]) => u === url))).toBeTrue();
      const remaining = fixture.componentInstance.photoPreviews();
      expect(remaining.map((p) => p.name)).toEqual(['b.png']);
      fixture.destroy();
      expect(revoke).toHaveBeenCalledWith(remaining[0].url);
    });

    it('sin fotos no sube nada ni envía media_ids', () => {
      fixture.componentInstance.sendPrompt('Solo texto');
      expect(appMedia.upload).not.toHaveBeenCalled();
      const payload = chatService.createStreamIntent.calls.mostRecent().args[1];
      expect(payload.mediaIds).toBeUndefined();
    });
  });

  it('QUI-1091: con kind landing sugiere pedidos de landing y envía el borrador de la landing', () => {
    fixture.componentRef.setInput('kind', 'landing');
    fixture.componentRef.setInput('draft', { schema_version: 1, blocks: [{ id: 'faq_1', type: 'faq', props: {} }] });
    fixture.detectChanges();

    expect(fixture.componentInstance.suggestions().some((t: string) => t.includes('formulario'))).toBeTrue();

    fixture.componentInstance.sendPrompt('Pon el formulario antes de las preguntas frecuentes');
    fixture.detectChanges();

    expect(chatService.createStreamIntent).toHaveBeenCalledWith(
      'landing',
      jasmine.objectContaining({
        draft: { schema_version: 1, blocks: [{ id: 'faq_1', type: 'faq', props: {} }] },
      }),
    );
  });

  it('QUI-1132: con otro transport y copy habla con ese backend, sin fotos ni textos de apps', () => {
    const waDraft = {
      design: { name: '', language: 'es', category: 'MARKETING', header: null, body: { text: '', examples: [] }, footer: null, buttons: [] },
      variable_bindings: { header: '', body: [], buttons: [] },
    };
    const transport = jasmine.createSpyObj('WaTransport', ['createStreamIntent', 'streamDesign', 'discardLast', 'resetConversation']);
    transport.createStreamIntent.and.returnValue(
      of({ conversation_id: 9, stream_id: 's-9', draft: waDraft, history_depth: 0, can_discard: false }),
    );
    transport.streamDesign.and.returnValue(stream$.asObservable());

    fixture.componentRef.setInput('kind', 'new');
    fixture.componentRef.setInput('draft', waDraft);
    fixture.componentRef.setInput('transport', transport);
    fixture.componentRef.setInput('allowPhotos', false);
    fixture.componentRef.setInput('copy', { ideas: ['Una plantilla de confirmación'], emptyTitle: 'Cuéntale a Vex qué mensaje quieres enviar' });
    fixture.detectChanges();

    expect(el().querySelector('[data-testid="vex-design-attach"]')).toBeNull();
    expect(el().textContent).toContain('Cuéntale a Vex qué mensaje quieres enviar');
    expect(fixture.componentInstance.suggestions()).toEqual(['Una plantilla de confirmación']);

    fixture.componentInstance.sendPrompt('Una plantilla de confirmación');
    fixture.detectChanges();

    expect(transport.createStreamIntent).toHaveBeenCalledWith('new', jasmine.objectContaining({ draft: waDraft }));
    expect(chatService.createStreamIntent).not.toHaveBeenCalled();
    expect(transport.streamDesign).toHaveBeenCalledWith('new', 9, 's-9');

    stream$.next({
      type: 'design_draft',
      app_kind: 'wa_template:new',
      op: 'apply',
      document: { ...waDraft, design: { ...waDraft.design, name: 'confirmacion' } },
      summary: 'Confirmación de pedido',
      touched_block_id: null,
      history_depth: 1,
      can_discard: true,
    } as VexDesignStreamChunk);
    stream$.next({ type: 'done' });
    fixture.detectChanges();

    const apply = el().querySelector('[data-testid="vex-design-apply"]') as HTMLButtonElement | null;
    expect(el().querySelector('[data-testid="vex-design-proposal-summary"]')?.textContent).toContain('Confirmación de pedido');
    expect(apply).toBeTruthy();
  });
});



@Component({
  selector: 'app-builder-preview-pane',
  standalone: true,
  template: '<div data-testid="preview-pane"></div>',
})
class StubBuilderPreviewPane {
  readonly frameSrc = input<string>('');
  readonly payload = input<any>(null);
  readonly selectedBlockId = input<string | null>(null);
  readonly device = model<BuilderDevice>('mobile');
  readonly blockSelect = output<string>();
}

function makeAdapter(kind: 'product_page' | 'store_home'): AppPageBuilderAdapter<Record<string, unknown>, Record<string, unknown>> {
  return {
    kind,
    icon: 'box',
    noun: kind === 'store_home' ? 'la tienda' : 'la página de producto',
    publishedToast: 'Publicada',
    catalog: kind === 'store_home' ? STORE_HOME_BUILDER_CATALOG : PRODUCT_PAGE_BUILDER_CATALOG,
    addressHint: 'https://mi.vendix.online',
    emptyContext: {},
    initialPage: () => baseDraft(),
    settings$: () => of({}),
    saveSettings$: () => of({}),
    context$: () => of({}),
    domains$: () => null,
    publishBlocker: () => null,
    publish$: () => of({}),
    unpublish$: () => of({}),
  };
}

describe('AppPageBuilderPageComponent · integración chat Vex (F4)', () => {
  async function mount(kind: 'product_page' | 'store_home', canManage: boolean) {
    const apps = jasmine.createSpyObj('StoreAppsService', ['get', 'savePage', 'activate', 'deactivate']);
    apps.get.and.returnValue(
      of({
        success: true,
        data: {
          key: kind,
          name: kind === 'store_home' ? 'Tienda en línea' : 'Product page',
          description: '',
          applies_to_store_industries: true,
          status: 'draft',
          enabled: true,
          domain: null,
          public_url: 'https://tienda.vendix.online',
          published_at: null,
          config: { page: baseDraft() },
        } as StoreAppDetail,
      }),
    );
    apps.savePage.and.returnValue(of({ success: true, data: { page: baseDraft() } }));

    await TestBed.configureTestingModule({
      imports: [AppPageBuilderPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        { provide: StoreAppsService, useValue: apps },
        {
          provide: AuthFacade,
          useValue: {
            userStoreName: signal('Mi Tienda'),
            userStore: signal({ logo_url: null }),
            hasPermission: (p: string) => canManage && p === 'store:apps:manage',
          },
        },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'info']),
        },
      ],
    })
      .overrideComponent(AppPageBuilderPageComponent, {
        remove: { imports: [BuilderPreviewPaneComponent] },
        add: { imports: [StubBuilderPreviewPane] },
      })
      .compileComponents();

    const fixture = TestBed.createComponent(AppPageBuilderPageComponent);
    fixture.componentRef.setInput('adapter', makeAdapter(kind));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return { fixture, apps };
  }

  it('QUI-1091: muestra el chat en store_home cuando el usuario tiene permiso', async () => {
    const { fixture } = await mount('store_home', true);
    expect(fixture.componentInstance.canUseDesignChat()).toBe(true);
    expect(fixture.componentInstance.actions().some((a) => a.id === 'design-chat')).toBe(true);
  });

  it('oculta el chat en product_page si el usuario no tiene permiso store:apps:manage', async () => {
    const { fixture } = await mount('product_page', false);
    expect(fixture.componentInstance.canUseDesignChat()).toBe(false);
    expect(fixture.componentInstance.actions().some((a) => a.id === 'design-chat')).toBe(false);
  });

  it('abre el panel, refresca la vista previa y resalta el bloque al aplicar, sin guardar solo', async () => {
    const { fixture, apps } = await mount('product_page', true);
    const cmp = fixture.componentInstance;

    expect(cmp.canUseDesignChat()).toBe(true);
    cmp.onAction('design-chat');
    fixture.detectChanges();

    expect(cmp.designChatOpen()).toBe(true);
    expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="vex-design-chat-panel"]')).toBeTruthy();

    // Aplicar cambio de Vex -> actualiza borrador, refresca previewPayload y resalta bloque
    cmp.onDesignChatApply({
      document: darkHeroDraft(),
      touchedBlockId: 'hero',
      summary: 'Portada: fondo oscuro',
    });
    fixture.detectChanges();

    expect(cmp.previewPayload().page.theme?.surface_color).toBe('#0F172A');
    expect(cmp.previewPayload().highlightedBlockId).toBe('hero');
    expect(cmp.highlightedBlockId()).toBe('hero');
    expect(cmp.dirty()).toBe(true);
    expect(apps.savePage).not.toHaveBeenCalled();

    // Descartar cambio -> revierte borrador y refresca previewPayload
    cmp.onDesignChatDiscard({
      document: baseDraft(),
      touchedBlockId: 'hero',
    });
    fixture.detectChanges();

    expect(cmp.previewPayload().page.theme).toBeUndefined();
    expect(apps.savePage).not.toHaveBeenCalled();
  });

  it('preserva historial, conversationId y propuestas al ocultar el panel o cambiar de pestaña', async () => {
    const { fixture } = await mount('product_page', true);
    const cmp = fixture.componentInstance;

    // Abre el panel y carga estado en la instancia montada.
    cmp.onAction('design-chat');
    fixture.detectChanges();

    const panelDebug = fixture.debugElement.query(
      (de) => de.componentInstance instanceof VexDesignChatPanelComponent,
    );
    expect(panelDebug).toBeTruthy();
    const panel = panelDebug.componentInstance as VexDesignChatPanelComponent;
    panel.conversationId.set(912);
    panel.messages.set([
      { id: 'u1', role: 'user', content: 'Cambia el fondo' },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Listo.',
        proposal: {
          document: darkHeroDraft(),
          previousDocument: baseDraft(),
          summary: 'Portada: fondo oscuro',
          touchedBlockId: 'hero',
          status: 'pending',
        },
      },
    ]);
    fixture.detectChanges();

    // 1. Ocultar el panel con el botón del encabezado no destruye su estado.
    cmp.onAction('design-chat');
    fixture.detectChanges();
    expect(cmp.designChatOpen()).toBe(false);

    // 2. Cambiar a Estilo y General y volver a Contenido mantiene la misma instancia.
    cmp.setTab('style');
    fixture.detectChanges();
    cmp.setTab('general');
    fixture.detectChanges();
    cmp.onAction('design-chat');
    fixture.detectChanges();

    expect(cmp.tab()).toBe('content');
    expect(cmp.designChatVisible()).toBe(true);

    const panelAfter = fixture.debugElement.query(
      (de) => de.componentInstance instanceof VexDesignChatPanelComponent,
    )?.componentInstance as VexDesignChatPanelComponent;
    expect(panelAfter).toBe(panel);
    expect(panelAfter.conversationId()).toBe(912);
    expect(panelAfter.messages().length).toBe(2);
    expect(panelAfter.messages()[1].proposal?.status).toBe('pending');
  });

});

/**
 * QUI-1199 (P13) · Diseñar con Vex en las plantillas: saldo de IA y propuesta
 * primero en la vista previa.
 *
 * Como dueño de una tienda en Configuración → Plantillas, quiero ver el cupo
 * de IA en el panel de Vex, saber qué hacer cuando se acaba y ver cada
 * propuesta en la vista previa antes de aplicarla, para no perder trabajo ni
 * quedarme bloqueado.
 */
describe('VexDesignChatPanelComponent · saldo de IA y vista previa (QUI-1199 P13)', () => {
  let fixture: ComponentFixture<VexDesignChatPanelComponent>;
  let transport: jasmine.SpyObj<VexDesignChatService>;
  let stream$: Subject<VexDesignStreamChunk>;
  let usage: jasmine.Spy;
  let navigate: jasmine.Spy;
  let previews: (VexDesignPreviewEvent | null)[];
  let applied: VexDesignApplyEvent[];

  const pool = (overrides: Partial<AiPoolStatusView> = {}): AiPoolStatusView => ({
    tier: 'esencial',
    tier_label: 'Esencial',
    tier_icon: null,
    windows: [
      { key: 'window', tokens_used: 10, tokens_cap: 100, approx_messages_used: 1, approx_messages_cap: 10, percent: 10, level: 'ok', resets_at: null },
      { key: 'month', tokens_used: 42, tokens_cap: 100, approx_messages_used: 4, approx_messages_cap: 10, percent: 42, level: 'ok', resets_at: null },
    ],
    level: 'ok',
    paused_by: null,
    paused_until: null,
    warning: null,
    ...overrides,
  });

  async function setup(initialPool: AiPoolStatusView | null = pool()): Promise<void> {
    stream$ = new Subject<VexDesignStreamChunk>();
    previews = [];
    applied = [];
    transport = jasmine.createSpyObj('VexDesignChatService', ['createStreamIntent', 'streamDesign', 'discardLast', 'resetConversation']);
    transport.createStreamIntent.and.returnValue(
      of({ conversation_id: 9, stream_id: 's-1', draft: baseDraft(), history_depth: 0, can_discard: false }),
    );
    transport.streamDesign.and.returnValue(stream$.asObservable());
    transport.discardLast.and.returnValue(of({}) as never);
    usage = jasmine.createSpy('getAiUsageReport').and.resolveTo(initialPool ? { ai_pool: initialPool } : {});

    await TestBed.configureTestingModule({
      imports: [VexDesignChatPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: VexDesignChatService, useValue: transport },
        { provide: SubscriptionAccessService, useValue: { getAiUsageReport: usage } },
        { provide: VexiVoicePipelineService, useValue: createPipelineStub() },
        { provide: VexiRealtimeService, useValue: { voiceConsentEnabled: () => Promise.resolve(false) } },
        { provide: VexApiService, useValue: { synthesizeSpeech: jasmine.createSpy('synthesizeSpeech') } },
        { provide: AppMediaService, useValue: { upload: jasmine.createSpy('upload') } },
      ],
    }).compileComponents();

    navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
    fixture = TestBed.createComponent(VexDesignChatPanelComponent) as ComponentFixture<VexDesignChatPanelComponent>;
    fixture.componentRef.setInput('kind', 'quotation');
    fixture.componentRef.setInput('draft', baseDraft());
    fixture.componentRef.setInput('open', true);
    fixture.componentInstance.previewDraft.subscribe((event) => previews.push(event));
    fixture.componentInstance.applyDraft.subscribe((event) => applied.push(event));
    fixture.detectChanges();
    await settle();
  }

  async function settle(): Promise<void> {
    await tick();
    fixture.detectChanges();
    await tick();
    fixture.detectChanges();
  }

  const el = () => fixture.nativeElement as HTMLElement;
  const byTestId = (id: string) => el().querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

  function proposeDarkHero(): void {
    fixture.componentInstance.sendPrompt('Pon la portada oscura');
    stream$.next({
      type: 'design_draft',
      app_kind: 'product_page',
      op: 'set_theme',
      document: darkHeroDraft(),
      summary: 'Portada: fondo oscuro',
      touched_block_id: 'hero',
      history_depth: 1,
      can_discard: true,
    });
    stream$.next({ type: 'done' });
    fixture.detectChanges();
  }

  it('muestra el saldo de IA disponible de la tienda en la cabecera (la ventana más usada)', async () => {
    await setup();

    expect(usage).toHaveBeenCalled();
    const balance = byTestId('vex-design-ai-balance')!;
    expect(balance.textContent).toContain('Saldo de IA');
    expect(balance.textContent).toContain('58 % disponible');
    expect(balance.textContent).not.toContain('usado');
    const bar = balance.querySelector('[role="progressbar"]')!;
    expect(bar.getAttribute('aria-valuenow')).toBe('58');
    expect(bar.getAttribute('aria-label')).toBe('Saldo de IA disponible');
  });

  it('un plan sin IA no muestra medidor y el panel sigue funcionando', async () => {
    await setup(null);
    expect(byTestId('vex-design-ai-balance')).toBeNull();
    expect((byTestId('vex-design-input') as HTMLTextAreaElement).disabled).toBeFalse();
  });

  it('sin saldo (429 AI_POOL_001): explica, ofrece Mejorar plan y Recargar, y bloquea solo el envío a Vex', async () => {
    await setup();
    usage.and.resolveTo({ ai_pool: pool({ level: 'paused', paused_message: 'Llegaste al tope de este mes.' }) });
    transport.createStreamIntent.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 429,
            error: { error_code: 'AI_POOL_001', message: 'Tu tienda alcanzó el tope de IA de su plan.' },
          }),
      ),
    );

    fixture.componentInstance.sendPrompt('Hazme un ticket minimalista');
    await settle();

    const card = byTestId('vex-design-no-balance')!;
    expect(card).toBeTruthy();
    expect(card.textContent).toContain('Puedes seguir editando a mano');
    expect(byTestId('vex-design-error')).toBeNull();
    expect(byTestId('vex-design-upgrade')).toBeTruthy();
    expect(byTestId('vex-design-topup')).toBeTruthy();
    expect((byTestId('vex-design-input') as HTMLTextAreaElement).disabled).toBeTrue();
    expect(applied).toEqual([]);

    fixture.componentInstance.upgradePlan();
    expect(navigate).toHaveBeenCalledWith('/admin/subscription/plans?from=vex_editor');
  });

  it('un cupo en pausa al abrir ya muestra el estado sin saldo; una recarga lo levanta', async () => {
    await setup(pool({ level: 'paused', paused_message: 'La IA de tu tienda está en pausa.' }));
    expect(byTestId('vex-design-no-balance')!.textContent).toContain('La IA de tu tienda está en pausa.');

    usage.and.resolveTo({ ai_pool: pool() });
    fixture.componentInstance.onTopupPurchased();
    await settle();

    expect(byTestId('vex-design-no-balance')).toBeNull();
    expect((byTestId('vex-design-input') as HTMLTextAreaElement).disabled).toBeFalse();
  });

  it('H17 · una pausa al abrir se levanta con Reintentar cuando el saldo volvio, y una lectura sin pausa tambien', async () => {
    await setup(pool({ level: 'paused', paused_message: 'La IA de tu tienda está en pausa.' }));
    expect(byTestId('vex-design-no-balance-retry')).toBeTruthy();

    // Todavia en pausa: Reintentar vuelve a leer y el estado sigue.
    fixture.componentInstance.retryWithoutBalance();
    await settle();
    expect(byTestId('vex-design-no-balance')).toBeTruthy();

    // El saldo volvio: la siguiente lectura levanta el estado sin recargar ni pulsar nada.
    usage.and.resolveTo({ ai_pool: pool() });
    await fixture.componentInstance.refreshAiPool();
    await settle();
    expect(byTestId('vex-design-no-balance')).toBeNull();
    expect((byTestId('vex-design-input') as HTMLTextAreaElement).disabled).toBeFalse();
  });

  it('H17 · Reintentar sin pedido previo lee el cupo y levanta la pausa si ya paso', async () => {
    await setup(pool({ level: 'paused', paused_message: 'La IA de tu tienda está en pausa.' }));
    usage.and.resolveTo({ ai_pool: pool() });
    (byTestId('vex-design-no-balance-retry')!.querySelector('button') ?? byTestId('vex-design-no-balance-retry')!).click();
    await settle();
    expect(byTestId('vex-design-no-balance')).toBeNull();
  });

  it('con la recarga pagando, no hay estado sin saldo y la cabecera lo dice', async () => {
    await setup(pool({ level: 'paused', source: 'topup', topup_tokens: 5000 }));
    expect(byTestId('vex-design-no-balance')).toBeNull();
    expect(byTestId('vex-design-ai-balance')!.textContent).toContain('Usando tu recarga');
  });

  it('r8 H10 · el saldo que se acaba a mitad de turno (frame real: done con execution.error_code) lleva al estado sin saldo', async () => {
    await setup();
    fixture.componentInstance.sendPrompt('Rediseña el correo');
    stream$.next({
      type: 'text',
      content: 'No pude obtener respuesta del sistema en este momento. Pídemelo de nuevo en un momento y lo intento otra vez.',
    });
    stream$.next({ type: 'done', execution: { outcome: 'failed', error_code: 'AI_POOL_001' } });
    await settle();

    expect(byTestId('vex-design-no-balance')!.textContent).toContain(
      'Tu tienda alcanzó el tope de IA de su plan mientras Vex trabajaba.',
    );
    expect(fixture.nativeElement.textContent).not.toContain('No pude obtener respuesta del sistema');
  });

  it('r9 H14 · con una propuesta pendiente, el saldo agotado a mitad de turno no dice que no hubo cambios', async () => {
    await setup();
    fixture.componentInstance.sendPrompt('Rediseña el correo');
    stream$.next({
      type: 'design_draft',
      app_kind: 'quotation',
      op: 'set_theme',
      document: baseDraft(),
      summary: 'Encabezado nuevo',
      history_depth: 1,
      can_discard: true,
    } as VexDesignStreamChunk);
    stream$.next({ type: 'done', execution: { outcome: 'failed', error_code: 'AI_POOL_001' } });
    await settle();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Dejé una propuesta lista, pero se agotó el cupo de IA antes de terminar.');
    expect(text).not.toContain('No hice cambios');
    expect(byTestId('vex-design-apply')).toBeTruthy();
  });

  it('r9 H14 · en un editor de plantillas, revertir lo aplicado se rotula como volver al diseño anterior sin guardar', async () => {
    await setup();
    fixture.componentRef.setInput('copy', { appliedDiscardTitle: 'Volver al diseño anterior (sin guardar; usa Historial para restaurar)' });
    fixture.componentInstance.sendPrompt('Rediseña el correo');
    stream$.next({
      type: 'design_draft',
      app_kind: 'quotation',
      op: 'set_theme',
      document: baseDraft(),
      summary: 'Encabezado nuevo',
      history_depth: 1,
      can_discard: true,
    } as VexDesignStreamChunk);
    stream$.next({ type: 'done' });
    await settle();
    (byTestId('vex-design-apply') as HTMLButtonElement).click();
    await settle();

    expect((byTestId('vex-design-discard') as HTMLButtonElement).title).toBe(
      'Volver al diseño anterior (sin guardar; usa Historial para restaurar)',
    );
  });

  it('un error AI_POOL_001 dentro del stream también lleva al estado sin saldo', async () => {
    await setup();
    fixture.componentInstance.sendPrompt('Rediseña el correo');
    stream$.next({ type: 'error', error_code: 'AI_POOL_001', error: 'Se acabó el cupo de IA.' });
    await settle();

    expect(byTestId('vex-design-no-balance')!.textContent).toContain('Se acabó el cupo de IA.');

    // «Reintentar» vuelve a enviar el último pedido.
    transport.createStreamIntent.calls.reset();
    fixture.componentInstance.retryWithoutBalance();
    await settle();
    expect(transport.createStreamIntent).toHaveBeenCalledWith('quotation', jasmine.objectContaining({ content: 'Rediseña el correo' }));
    expect(byTestId('vex-design-no-balance')).toBeNull();
  });

  it('cada turno vuelve a leer el cupo cuando termina', async () => {
    await setup();
    const before = usage.calls.count();
    proposeDarkHero();
    await settle();
    expect(usage.calls.count()).toBeGreaterThan(before);
  });

  it('la propuesta pendiente viaja a la vista previa del editor y se va al descartarla', async () => {
    await setup();
    proposeDarkHero();
    await settle();

    expect(previews.length).toBe(1);
    expect(previews[0]!.summary).toBe('Portada: fondo oscuro');
    expect((previews[0]!.document as AppPageDocument).theme?.surface_color).toBe('#0F172A');

    fixture.componentInstance.discardPendingProposal();
    await settle();

    expect(previews[previews.length - 1]).toBeNull();
    expect(transport.discardLast).toHaveBeenCalledWith('quotation', 9);
    expect(applied).toEqual([]);
  });

  it('«Aplicar» desde la barra de la vista previa aplica la misma propuesta y cierra la vista previa', async () => {
    await setup();
    proposeDarkHero();
    await settle();

    fixture.componentInstance.applyPendingProposal();
    await settle();

    expect(applied.length).toBe(1);
    expect((applied[0].document as AppPageDocument).theme?.surface_color).toBe('#0F172A');
    expect(previews[previews.length - 1]).toBeNull();
  });

  it('muestra el aviso fijo del editor (qué hace Aplicar o la regla del canal)', async () => {
    await setup();
    fixture.componentRef.setInput('copy', { notice: 'Esta plantilla deberá pasar de nuevo por la aprobación de Meta.' });
    fixture.detectChanges();
    expect(byTestId('vex-design-notice')!.textContent).toContain('aprobación de Meta');
  });
});
