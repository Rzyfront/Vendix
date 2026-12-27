import { DestroyRef, Directive, ElementRef, inject } from '@angular/core';
import { VexFabClearanceService } from './vex-fab-clearance.service';

/**
 * Put it on a bar fixed at the bottom with the page's main buttons: the
 * floating Vex sits on top of it instead of covering «Cobrar» or «Crear».
 */
@Directive({ selector: '[appVexFabClear]', standalone: true })
export class VexFabClearDirective {
  constructor() {
    const bar = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    inject(DestroyRef).onDestroy(
      inject(VexFabClearanceService).keepClear(bar),
    );
  }
}
