import { DestroyRef, DOCUMENT, inject } from '@angular/core';

/**
 * QUI-1340: marca `<html data-ui-keyboard>` mientras la persona navega con Tab.
 * En los campos de texto `:focus-visible` también aplica al hacer clic, así que
 * `src/styles/ui-volume.scss` usa esta marca para reforzar el foco solo con teclado.
 */
export function trackKeyboardModality(): void {
  const document = inject(DOCUMENT);
  const html = document.documentElement;
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Tab') html.setAttribute('data-ui-keyboard', '');
  };
  const onPointer = () => html.removeAttribute('data-ui-keyboard');

  document.addEventListener('keydown', onKey, true);
  document.addEventListener('pointerdown', onPointer, true);
  inject(DestroyRef).onDestroy(() => {
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('pointerdown', onPointer, true);
    onPointer();
  });
}
