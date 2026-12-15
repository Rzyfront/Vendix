import {
  DestroyRef,
  Directive,
  ElementRef,
  afterNextRender,
  inject,
} from '@angular/core';

import { StoreUiService } from '../../services/store-ui.service';

/**
 * Publica el alto REAL de una barra fija inferior (crece con los avisos y el
 * área segura del iPhone) para que el layout deje ese espacio bajo el pie de la
 * tienda. Oculta (`display: none` en escritorio) mide 0 y no reserva nada.
 */
@Directive({ selector: '[appBottomBarClearance]', standalone: true })
export class BottomBarClearanceDirective {
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly storeUi = inject(StoreUiService);

  constructor() {
    const destroyRef = inject(DestroyRef);
    let observer: ResizeObserver | null = null;

    afterNextRender(() => {
      const bar = this.el.nativeElement;
      const publish = () =>
        this.storeUi.setBottomBarHeight(this, bar.offsetHeight);
      publish();
      if (typeof ResizeObserver === 'undefined') return;
      observer = new ResizeObserver(publish);
      observer.observe(bar, { box: 'border-box' });
    });

    destroyRef.onDestroy(() => {
      observer?.disconnect();
      this.storeUi.setBottomBarHeight(this, 0);
    });
  }
}
