import { Pipe, PipeTransform } from '@angular/core';

import { panelClock } from '../utils/panel-reading.util';

/**
 * QUI-1395 · Una hora de reloj («14:30») como la lee la persona en el panel.
 * Impura para seguir el cambio al instante. En tiquetes y páginas públicas la
 * hora va sin esta pipe.
 */
@Pipe({ name: 'panelClock', standalone: true, pure: false })
export class PanelClockPipe implements PipeTransform {
  transform(value: string | null | undefined): string {
    return value ? panelClock(value) : '';
  }
}
