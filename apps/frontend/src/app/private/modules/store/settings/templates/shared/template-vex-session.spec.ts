import { signal } from '@angular/core';
import type { EmailTemplateDraftDocument } from '../../../apps/services/vex-design-chat.service';
import { TemplateVexSession, type TemplateVexLoadReason } from './template-vex-session';

/**
 * QUI-1199 (P13, D14) · Propuesta de Vex primero en la vista previa.
 *
 * Como dueño de una tienda que diseña una plantilla con Vex, quiero ver cada
 * propuesta en la vista previa antes de decidir, y que «Descartar» me deje
 * exactamente como estaba, para probar ideas sin perder mi diseño.
 */
describe('TemplateVexSession (QUI-1199 P13)', () => {
  const doc = (subject: string): EmailTemplateDraftDocument => ({ subject, mjml: `<mjml>${subject}</mjml>` });

  function setup() {
    const current = signal<EmailTemplateDraftDocument | null>(doc('Mío'));
    const loads: [string, TemplateVexLoadReason][] = [];
    const session = new TemplateVexSession<EmailTemplateDraftDocument>({
      read: () => current(),
      load: (document, reason) => {
        current.set(document);
        loads.push([document.subject, reason]);
      },
    });
    return { current, loads, session };
  }

  it('una propuesta pendiente se ve en el editor y el panel sigue trabajando sobre el diseño anterior', () => {
    const { current, session } = setup();
    session.preview({ document: doc('Vex'), summary: 'Colores de marca', touchedBlockId: null });

    expect(current()!.subject).toBe('Vex');
    expect(session.previewing()).toBeTrue();
    expect(session.proposal()).toBe('Colores de marca');
    expect(session.draft()!.subject).toBe('Mío');
  });

  it('«Descartar» una propuesta pendiente devuelve exactamente lo que había', () => {
    const { current, loads, session } = setup();
    session.preview({ document: doc('Vex 1'), summary: 'a', touchedBlockId: null });
    session.preview({ document: doc('Vex 2'), summary: 'b', touchedBlockId: null });
    session.preview(null);

    expect(current()!.subject).toBe('Mío');
    expect(loads[loads.length - 1]).toEqual(['Mío', 'restore']);
    expect(session.previewing()).toBeFalse();
    expect(session.proposal()).toBeNull();
  });

  it('«Aplicar» deja lo que se ve (con los retoques hechos mientras se miraba) y no restaura nada después', () => {
    const { current, session } = setup();
    session.preview({ document: doc('Vex'), summary: 'a', touchedBlockId: null });
    current.set(doc('Vex retocado'));

    session.apply({ document: doc('Vex'), summary: 'a', touchedBlockId: null });
    session.preview(null);

    expect(current()!.subject).toBe('Vex retocado');
    expect(session.previewing()).toBeFalse();
    expect(session.draft()!.subject).toBe('Vex retocado');
  });

  it('«Aplicar» sin vista previa carga la propuesta', () => {
    const { loads, session } = setup();
    session.apply({ document: doc('Vex'), summary: 'a', touchedBlockId: null });
    expect(loads).toEqual([['Vex', 'apply']]);
  });

  it('revertir un cambio aplicado carga lo que manda el panel', () => {
    const { current, loads, session } = setup();
    session.apply({ document: doc('Vex'), summary: 'a', touchedBlockId: null });
    session.discard({ document: doc('Mío'), touchedBlockId: null });
    expect(current()!.subject).toBe('Mío');
    expect(loads[loads.length - 1]).toEqual(['Mío', 'revert']);
  });

  it('mientras el editor carga no hay nada que previsualizar', () => {
    const { current, loads, session } = setup();
    current.set(null);
    session.preview({ document: doc('Vex'), summary: 'a', touchedBlockId: null });
    expect(loads).toEqual([]);
    expect(session.previewing()).toBeFalse();
  });

  it('el panel se monta una vez y queda vivo', () => {
    const { session } = setup();
    expect(session.mounted()).toBeFalse();
    session.mount();
    expect(session.mounted()).toBeTrue();
  });
});
