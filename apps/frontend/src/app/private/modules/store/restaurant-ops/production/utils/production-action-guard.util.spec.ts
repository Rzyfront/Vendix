import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { openDialogOnce, productionErrorMessage } from './production-action-guard.util';

describe('openDialogOnce (QUI-1041)', () => {
  it('two calls in a row open a single dialog', async () => {
    const lock = signal(false);
    let answer!: (ok: boolean) => void;
    const open = jasmine
      .createSpy('open')
      .and.callFake(() => new Promise<boolean>((resolve) => (answer = resolve)));

    const first = openDialogOnce(lock, open);
    const second = openDialogOnce(lock, open);

    expect(open).toHaveBeenCalledTimes(1);
    expect(await second).toBeNull();
    answer(true);
    expect(await first).toBeTrue();
    expect(lock()).toBeFalse();
  });

  it('cancelling the dialog releases the lock', async () => {
    const lock = signal(false);
    const open = jasmine.createSpy('open').and.resolveTo(false);

    expect(await openDialogOnce(lock, open)).toBeFalse();
    expect(lock()).toBeFalse();
    await openDialogOnce(lock, open);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('releases the lock when the dialog fails', async () => {
    const lock = signal(false);
    await expectAsync(openDialogOnce(lock, () => Promise.reject(new Error('x')))).toBeRejected();
    expect(lock()).toBeFalse();
  });
});

describe('productionErrorMessage (QUI-1041)', () => {
  it('keeps a message already mapped by the service', () => {
    expect(productionErrorMessage('La orden ya está en producción', 'fallback')).toBe(
      'La orden ya está en producción',
    );
  });

  it('reads the backend message of a raw HttpErrorResponse (409)', () => {
    const err = new HttpErrorResponse({
      status: 409,
      error: { success: false, message: 'La orden ya fue iniciada' },
    });
    expect(productionErrorMessage(err, 'Error al iniciar la producción')).toBe(
      'La orden ya fue iniciada',
    );
  });

  it('falls back to the action text for anything else', () => {
    expect(productionErrorMessage(new Error('boom'), 'Error al iniciar la producción')).toBe(
      'Error al iniciar la producción',
    );
    expect(productionErrorMessage('', 'Error al iniciar la producción')).toBe(
      'Error al iniciar la producción',
    );
  });
});
