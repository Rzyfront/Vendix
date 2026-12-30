import { CUSTOM_ELEMENTS_SCHEMA, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { PanelVoicePreferencesService } from '../../../core/services/panel-voice-preferences.service';
import { PanelVoiceTestService } from '../../../core/services/panel-voice-test.service';
import { VexiApiService } from '../../../core/services/vexi-api.service';
import { VexiVoicePipelineService } from '../../../core/services/vexi-voice-pipeline.service';
import { VexiFacade } from '../../../core/store/vexi/vexi.facade';
import { VexiPanelComponent } from './vexi-panel.component';

/**
 * Como dueño, cuando Vexi me lleva al importador, quiero un botón que lo abra
 * en la misma pestaña, para no perder lo que estaba haciendo (ODD §16.5, D21).
 */
describe('VexiPanelComponent · botón del importador (e2-11)', () => {
  const PATH = '/admin/settings/imports/run-12?context=products&from=vexi&conversation=5';
  let fixture: ComponentFixture<VexiPanelComponent>;
  let navigateByUrl: jasmine.Spy;
  const messages = signal<unknown[]>([]);
  const streamingContent = signal('');

  function say(content: string): HTMLAnchorElement {
    messages.set([{ id: 1, role: 'assistant', content }]);
    fixture.detectChanges();
    return (fixture.nativeElement as HTMLElement).querySelector<HTMLAnchorElement>('.vexi-md a')!;
  }
  /** Whether the panel took the click (the browser is always kept from leaving). */
  function click(link: HTMLElement, init: MouseEventInit = {}): boolean {
    let taken = false;
    const stop = (event: Event) => {
      taken = event.defaultPrevented;
      event.preventDefault();
    };
    document.addEventListener('click', stop, { once: true });
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
    return taken;
  }

  beforeEach(() => {
    messages.set([]);
    streamingContent.set('');
    navigateByUrl = jasmine.createSpy('navigateByUrl').and.resolveTo(true);
    TestBed.configureTestingModule({
      imports: [VexiPanelComponent],
      providers: [
        { provide: Router, useValue: { navigateByUrl } },
        {
          provide: VexiFacade,
          useValue: {
            conversations: signal([]),
            messages,
            activeConversationId: signal(5),
            streamingContent,
            streamingProgress: signal(null),
            isSending: signal(false),
            error: signal(null),
            toolSteps: signal([]),
            pendingProposal: signal(null),
            activeTask: signal(null),
            objective: signal(null),
            loadConversations: () => undefined,
          },
        },
        { provide: VexiApiService, useValue: {} },
        {
          provide: VexiVoicePipelineService,
          useValue: {
            recording: signal(false),
            speaking: signal(false),
            state: signal('idle'),
            errorMessage: signal(null),
            interrupt: () => undefined,
            cancelRecording: () => undefined,
          },
        },
        { provide: PanelVoicePreferencesService, useValue: { activeSource: signal('device'), mode: signal('device') } },
        { provide: PanelVoiceTestService, useValue: { testing: signal(false), notice: signal(null) } },
      ],
    }).overrideComponent(VexiPanelComponent, { set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] } });
    fixture = TestBed.createComponent(VexiPanelComponent);
    fixture.detectChanges();
  });

  it('un enlace al importador es un botón que navega dentro de la app', () => {
    const link = say(`Tu archivo está listo: [Abrir la importación](${PATH})`);
    expect(link.textContent).toBe('Abrir la importación');
    expect(link.classList).toContain('vexi-md__action');
    expect(link.hasAttribute('target')).toBeFalse();
    expect(click(link)).toBeTrue();
    expect(navigateByUrl).toHaveBeenCalledOnceWith(PATH);
  });

  it('también con el dominio de esta tienda escrito, y mientras Vexi responde', () => {
    expect(say(`[Abrir](${location.origin}/admin/settings/imports)`).getAttribute('href')).toBe('/admin/settings/imports');
    messages.set([]);
    streamingContent.set(`[Abrir](${PATH})`);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('.vexi-md a.vexi-md__action')).not.toBeNull();
  });

  for (const url of [
    'https://example.com/admin/settings/imports/run-12',
    '/admin/settings/imports-old',
    '/admin/products',
    '/admin/settings/imports/../../products',
  ]) {
    it(`${url} sigue siendo un enlace que abre otra pestaña`, () => {
      const link = say(`[Ver](${url})`);
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.classList).not.toContain('vexi-md__action');
      expect(click(link)).toBeFalse();
      expect(navigateByUrl).not.toHaveBeenCalled();
    });
  }

  it('Cmd/Ctrl + clic lo deja al navegador', () => {
    const link = say(`[Abrir](${PATH})`);
    expect(click(link, { ctrlKey: true })).toBeFalse();
    expect(click(link, { metaKey: true })).toBeFalse();
    expect(navigateByUrl).not.toHaveBeenCalled();
  });
});
