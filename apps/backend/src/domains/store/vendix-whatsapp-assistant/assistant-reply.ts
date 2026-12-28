import { OutboundInteractive } from '../../../messaging/interfaces/messaging.interface';
import { CHOICE } from './assistant-commands';

/** Lo que responde el asistente de WhatsApp. */
export interface Reply {
  kind: string;
  body: string;
  interactive?: OutboundInteractive;
  store_id?: number;
}

/** Meta: 10 filas por lista, 20 letras por botón, 24 por título y 72 por descripción. */
export const LIST_ROWS = 10;
export const BUTTON_TITLE = 20;
export const ROW_TITLE = 24;
export const ROW_DESCRIPTION = 72;

export const MENU_BUTTON = { id: CHOICE.menu, title: 'Ver menú' };
export const SUPPORT_BUTTON = { id: CHOICE.support, title: 'Hablar con soporte' };

export const buttons = (...list: { id: string; title: string }[]): OutboundInteractive => ({
  type: 'buttons',
  buttons: list,
});

export function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
