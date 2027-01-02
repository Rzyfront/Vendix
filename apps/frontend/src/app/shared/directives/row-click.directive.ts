import { Directive, input, output } from '@angular/core';

/** Controles que conservan su propio clic aunque estén dentro de la fila. */
const ROW_CONTROLS = [
  'a',
  'button',
  'input',
  'select',
  'textarea',
  'label',
  'summary',
  '[contenteditable]',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="menuitem"]',
  'app-row-actions-menu',
].join(',');

/**
 * QUI-1556 — abre el detalle desde la fila (o tarjeta): clic en cualquier parte,
 * o Enter/Espacio con el foco en ella. Los controles de adentro (casilla,
 * interruptor, enlace, botones, «⋯») no la disparan, ni tampoco seleccionar
 * texto para copiarlo.
 *
 * `app-table` y `app-item-list` ya la usan; en una tabla propia va en el `<tr>`.
 * No cambia el `role`: la fila sigue siendo fila para el lector de pantalla.
 */
@Directive({
  selector: '[appRowClick]',
  standalone: true,
  host: {
    '[class.cursor-pointer]': 'appRowClickable()',
    '[attr.tabindex]': 'appRowClickable() ? 0 : null',
    '(click)': 'onClick($event)',
    '(keydown.enter)': 'onKey($event)',
    '(keydown.space)': 'onKey($event)',
  },
})
export class RowClickDirective {
  /** `false`: esta fila no tiene detalle; no recibe foco ni cursor de enlace. */
  readonly appRowClickable = input<boolean>(true);

  readonly appRowClick = output<void>();

  protected onClick(event: MouseEvent): void {
    const row = event.currentTarget as HTMLElement;
    const control = (event.target as Element | null)?.closest?.(ROW_CONTROLS);
    if (control && control !== row && row.contains(control)) return;
    if (this.isSelectingText(row)) return;
    this.appRowClick.emit();
  }

  /** Solo con el foco en la fila, no en un control de adentro. */
  protected onKey(event: Event): void {
    if (!this.appRowClickable() || event.target !== event.currentTarget) return;
    // Espacio desplazaría la página.
    event.preventDefault();
    this.appRowClick.emit();
  }

  private isSelectingText(row: HTMLElement): boolean {
    const selection = window.getSelection();
    return !!selection && !selection.isCollapsed && row.contains(selection.anchorNode);
  }
}
