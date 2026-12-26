import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { UI_SCALE_OPTIONS } from '../../../core/services/ui-scale.service';
import { type DialogConfig, DialogService, UNSAVED_CHANGES_DIALOG } from '../dialog/dialog.service';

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

// Al salir de Mi perfil o de Configuración con cambios sin guardar.
describe('ConfirmationModalComponent — botones de «Cambios sin guardar»', () => {
  const frame = window.frameElement as HTMLElement | null;
  const originalWidth = frame?.style.width ?? '';
  const root = document.documentElement;

  afterEach(() => {
    if (frame) frame.style.width = originalWidth;
    root.removeAttribute('data-ui-scale');
  });

  async function open(config?: DialogConfig): Promise<{ modal: HTMLElement; close: () => void }> {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    const dialog = TestBed.inject(DialogService);
    void dialog.confirm(
      {
        title: 'Cambios sin guardar',
        message: 'Si sales ahora, se perderán.',
        confirmText: 'Salir sin guardar',
        cancelText: 'Seguir editando',
        confirmVariant: 'danger',
      },
      config,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    return {
      modal: document.querySelector<HTMLElement>('app-confirmation-modal')!,
      close: () => dialog.vexiResolvePending(false),
    };
  }

  for (const width of [360, 1440]) {
    // Los cinco niveles de «Tamaño».
    for (const { level } of UI_SCALE_OPTIONS) {
      it(`a ${width} px en «${level}» se leen completos y caben en la ventana`, async () => {
        if (!frame) return pending('Karma corre sin iframe: no se puede fijar el ancho');
        frame.style.width = `${width}px`;
        root.setAttribute('data-ui-scale', level);
        const { modal, close } = await open(UNSAVED_CHANGES_DIALOG);
        const footer = modal.querySelector<HTMLElement>('.modal-footer')!.getBoundingClientRect();
        const texts = Array.from(modal.querySelectorAll<HTMLElement>('.btn-text'));
        expect(texts.map((el) => el.textContent!.trim())).toEqual(['Seguir editando', 'Salir sin guardar']);
        for (const el of texts) {
          expect(el.clientWidth).toBeGreaterThan(0);
          expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth);
          const button = el.closest('button')!.getBoundingClientRect();
          expect(button.left).toBeGreaterThanOrEqual(footer.left);
          expect(button.right).toBeLessThanOrEqual(footer.right);
        }
        if (width === 1440) {
          const tops = texts.map((el) => el.getBoundingClientRect().top);
          expect(tops[0]).withContext('en computador van en una sola fila').toBeCloseTo(tops[1], 0);
        }
        close();
      });
    }
  }

  it('las demás confirmaciones conservan su ancho y su fila de botones', async () => {
    if (!frame) return pending('Karma corre sin iframe: no se puede fijar el ancho');
    frame.style.width = '1440px';
    const { modal, close } = await open();
    expect(modal.querySelector('[role="dialog"]')!.clientWidth).toBe(384);
    expect(getComputedStyle(modal.querySelector('.modal-footer')!).flexWrap).toBe('nowrap');
    close();
  });
});
