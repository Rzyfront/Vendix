import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DialogService } from '../dialog/dialog.service';

// QUI-1362 — la pregunta de cierre de mesa se lee completa en celular y en computador.
describe('ConfirmationModalComponent — botones de «¿Desea cerrar mesa?»', () => {
  // Karma corre dentro de un iframe: su ancho es el que ven los media queries.
  const frame = window.frameElement as HTMLElement | null;
  const originalWidth = frame?.style.width ?? '';

  afterEach(() => {
    if (frame) frame.style.width = originalWidth;
  });

  for (const width of [390, 1440]) {
    it(`a ${width} px ningún botón recorta su texto`, async () => {
      if (!frame) return pending('Karma corre sin iframe: no se puede fijar el ancho');
      frame.style.width = `${width}px`;
      expect(window.innerWidth).toBe(width);

      TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
      const dialog = TestBed.inject(DialogService);
      const answer = dialog.confirm(
        {
          title: '¿Desea cerrar mesa?',
          message: 'El cobro se registró. ¿Desea cerrar la mesa «M1»?',
          confirmText: 'Sí cerrar mesa',
          cancelText: 'No cerrar mesa',
        },
        { size: 'md' },
      );
      await new Promise((resolve) => setTimeout(resolve, 100));

      const texts = Array.from(
        document.querySelectorAll<HTMLElement>('app-confirmation-modal .btn-text'),
      ).filter((el) => el.textContent!.includes('cerrar mesa'));
      expect(texts.map((el) => el.textContent!.trim())).toEqual(['No cerrar mesa', 'Sí cerrar mesa']);
      for (const el of texts) {
        expect(el.clientWidth).toBeGreaterThan(0);
        expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth);
      }

      dialog.vexiResolvePending(false);
      expect(await answer).toBeFalse();
    });
  }
});
