import { formatDate } from '@angular/common';
import { LOCALE_ID, Pipe, PipeTransform, inject } from '@angular/core';

import { panelDateFormat } from '../utils/panel-reading.util';

/**
 * QUI-1395 · `date` para lo que se lee en el panel: la hora sale de 12 o 24
 * según la persona. Impura para seguir el cambio al instante; el resultado se
 * recuerda. En documentos, tiquetes y páginas públicas se usa `date`.
 */
@Pipe({ name: 'panelDate', standalone: true, pure: false })
export class PanelDatePipe implements PipeTransform {
  private readonly locale = inject(LOCALE_ID);
  private key: readonly unknown[] = [];
  private text: string | null = null;

  transform(
    value: Date | string | number | null | undefined,
    format: string,
    timezone?: string,
    locale: string = this.locale,
  ): string | null {
    if (value === null || value === undefined || value === '' || value !== value) return null;
    const pattern = panelDateFormat(format);
    const time = value instanceof Date ? value.getTime() : value;
    const key = [time, pattern, timezone, locale];
    if (key.some((part, index) => part !== this.key[index])) {
      this.text = formatDate(value, pattern, locale, timezone);
      this.key = key;
    }
    return this.text;
  }
}
