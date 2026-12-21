import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { ConfirmOutcome, DialogService } from './dialog.service';

/**
 * PR #2011 r8 M1 — Como comprador, si cierro con la X o con Escape la ventana
 * «¿Pedir con estos datos?», quiero que eso cuente como «cerrar» (no como
 * «No soy yo») y que quien la abrió se entere, para que el botón que la abrió
 * no quede trabado.
 */
describe('DialogService.confirmChoice — cerrar sin elegir', () => {
  let dialog: DialogService;

  const flush = () => new Promise<void>((r) => setTimeout(r));
  const modalButtons = () =>
    Array.from(document.body.querySelectorAll<HTMLButtonElement>('app-confirmation-modal button'));
  const closeButton = () =>
    document.body.querySelector<HTMLButtonElement>('app-confirmation-modal button[aria-label="Cerrar modal"]');
  const byText = (text: string) =>
    modalButtons().find((b) => b.textContent?.includes(text)) ?? null;

  const open = () =>
    dialog.confirmChoice({
      title: '¿Pedir con estos datos?',
      message: 'Luis · 300•••2233',
      confirmText: 'Sí, soy yo',
      cancelText: 'No soy Luis',
    });

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    dialog = TestBed.inject(DialogService);
  });
  afterEach(() => {
    document.body.querySelectorAll('app-confirmation-modal').forEach((n) => n.remove());
  });

  it('la X resuelve «dismiss», quita la ventana y no deja un confirm pendiente', async () => {
    const result = open();
    await flush();
    expect(dialog.pendingConfirm()).not.toBeNull();
    closeButton()!.click();

    await expectAsync(result).toBeResolvedTo('dismiss' as ConfirmOutcome);
    expect(document.body.querySelector('app-confirmation-modal')).toBeNull();
    expect(dialog.pendingConfirm()).toBeNull();
  });

  it('Escape también resuelve «dismiss»', async () => {
    const result = open();
    await flush();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

    await expectAsync(result).toBeResolvedTo('dismiss' as ConfirmOutcome);
  });

  it('«No soy Luis» resuelve «cancel» y «Sí, soy yo» resuelve «confirm»', async () => {
    const no = open();
    await flush();
    byText('No soy Luis')!.click();
    await expectAsync(no).toBeResolvedTo('cancel' as ConfirmOutcome);

    const yes = open();
    await flush();
    byText('Sí, soy yo')!.click();
    await expectAsync(yes).toBeResolvedTo('confirm' as ConfirmOutcome);
  });
});
