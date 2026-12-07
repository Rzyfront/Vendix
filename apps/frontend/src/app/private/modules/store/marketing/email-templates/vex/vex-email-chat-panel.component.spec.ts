import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of } from 'rxjs';
import { VexPanelPresenceService } from '../../../../../../shared/components/vex-floating-avatar/vex-panel-presence.service';
import { VexEmailDesignService, VexEmailStreamChunk } from './vex-email-design.service';
import { VexEmailChatPanelComponent, VexEmailProposal } from './vex-email-chat-panel.component';

const PREVIOUS = { subject: 'Asunto', mjml: '<mjml><mj-body></mj-body></mjml>' };
const PROPOSED = {
  subject: 'Navidad en {{store.name}}',
  mjml: '<mjml><mj-body><mj-section><mj-column><mj-image src="{{store.logo_url}}" /></mj-column></mj-section></mj-body></mjml>',
};

describe('VexEmailChatPanelComponent (QUI-1131 Diseñar con Vex)', () => {
  let fixture: ComponentFixture<VexEmailChatPanelComponent>;
  let service: jasmine.SpyObj<VexEmailDesignService>;
  let stream$: Subject<VexEmailStreamChunk>;
  let applied: VexEmailProposal[];
  let discarded: { subject: string; mjml: string }[];

  async function setup(open = true) {
    stream$ = new Subject<VexEmailStreamChunk>();
    applied = [];
    discarded = [];
    service = jasmine.createSpyObj('VexEmailDesignService', ['createStreamIntent', 'stream', 'discard', 'reset']);
    service.createStreamIntent.and.returnValue(
      of({ conversation_id: 77, stream_id: 'stream-1', history_depth: 0, can_discard: false }),
    );
    service.stream.and.returnValue(stream$.asObservable());
    service.discard.and.returnValue(of(undefined));
    service.reset.and.returnValue(of(undefined));

    await TestBed.configureTestingModule({
      imports: [VexEmailChatPanelComponent],
      providers: [provideZonelessChangeDetection(), { provide: VexEmailDesignService, useValue: service }],
    }).compileComponents();

    fixture = TestBed.createComponent(VexEmailChatPanelComponent);
    fixture.componentRef.setInput('templateId', 'new');
    fixture.componentRef.setInput('draft', PREVIOUS);
    fixture.componentRef.setInput('open', open);
    fixture.componentInstance.applyDraft.subscribe((d) => applied.push(d));
    fixture.componentInstance.discardDraft.subscribe((d) => discarded.push(d));
    fixture.detectChanges();
  }

  const el = () => fixture.nativeElement as HTMLElement;
  const q = (id: string) => el().querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

  async function propose() {
    fixture.componentInstance.sendPrompt('Haz una promo de Navidad con mi logo');
    fixture.detectChanges();
    stream$.next({ type: 'tool_call', tool: { name: 'vex_email_apply' } });
    stream$.next({ type: 'design_draft', ...PROPOSED, summary: 'Agregué el banner de Navidad' });
    stream$.next({ type: 'text', content: 'Listo, revisa la propuesta.' });
    stream$.next({ type: 'done' });
    stream$.complete();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('cerrado no pinta nada y muestra las sugerencias en español al abrirse', async () => {
    await setup(false);
    expect(q('vex-email-chat-panel')).toBeNull();
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();
    expect(q('vex-email-chat-panel')).toBeTruthy();
    expect(el().querySelectorAll('[data-testid="vex-email-suggestion"]').length).toBe(4);
    expect(el().textContent).toContain('Haz una promo de Navidad con mi logo y un botón a la tienda');
  });

  it('envía el borrador del diseñador (plantilla nueva) y muestra la tarjeta de propuesta con el resumen', async () => {
    await setup();
    await propose();

    expect(service.createStreamIntent).toHaveBeenCalledWith('new', {
      content: 'Haz una promo de Navidad con mi logo',
      draft: PREVIOUS,
      conversationId: null,
    });
    expect(service.stream).toHaveBeenCalledWith('new', 77, 'stream-1');
    expect(q('vex-email-proposal')?.textContent).toContain('Vex propone un cambio');
    expect(q('vex-email-proposal-summary')?.textContent).toContain('Agregué el banner de Navidad');
    expect(applied.length).toBe(0);
  });

  it('Aplicar emite applyDraft con el MJML propuesto y cierra la tarjeta', async () => {
    await setup();
    await propose();

    (q('vex-email-apply')!.querySelector('button') ?? q('vex-email-apply')!).click();
    fixture.detectChanges();

    expect(applied).toEqual([{ ...PROPOSED, summary: 'Agregué el banner de Navidad' }]);
    expect(discarded.length).toBe(0);
    expect(q('vex-email-proposal')).toBeNull();
  });

  it('Descartar emite discardDraft con el borrador previo y avisa al servidor', async () => {
    await setup();
    await propose();

    (q('vex-email-discard')!.querySelector('button') ?? q('vex-email-discard')!).click();
    fixture.detectChanges();

    expect(discarded).toEqual([PREVIOUS]);
    expect(applied.length).toBe(0);
    expect(service.discard).toHaveBeenCalledWith('new', 77, PREVIOUS);
    expect(q('vex-email-proposal')).toBeNull();
  });

  it('usa el id de la plantilla guardada y «Nueva conversación» reinicia el hilo', async () => {
    await setup();
    fixture.componentRef.setInput('templateId', 12);
    fixture.detectChanges();
    await propose();
    expect(service.createStreamIntent.calls.mostRecent().args[0]).toBe(12);

    fixture.componentInstance.resetConversation();
    fixture.detectChanges();
    expect(service.reset).toHaveBeenCalledWith(12, 77);
    expect(fixture.componentInstance.messages().length).toBe(0);
    expect(fixture.componentInstance.proposal()).toBeNull();
  });

  it('un error de Vex se muestra y no deja propuesta', async () => {
    await setup();
    fixture.componentInstance.sendPrompt('Haz algo');
    stream$.next({ type: 'error', error: 'Tu plan no incluye el diseño con Vex.' });
    fixture.detectChanges();
    expect(q('vex-email-error')?.textContent).toContain('Tu plan no incluye');
    expect(fixture.componentInstance.proposal()).toBeNull();
  });

  it('oculta el botón flotante de Vex solo mientras el panel está abierto', async () => {
    await setup(false);
    const presence = TestBed.inject(VexPanelPresenceService);
    expect(presence.anyOpen()).toBeFalse();
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(presence.anyOpen()).toBeTrue();
    fixture.destroy();
    expect(presence.anyOpen()).toBeFalse();
  });
});
