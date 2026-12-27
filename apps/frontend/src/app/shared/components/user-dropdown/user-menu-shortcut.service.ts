import { Injectable, signal } from '@angular/core';

/** Una opción que un módulo pone en el menú de la foto mientras le sirva a la persona. */
export interface UserMenuShortcut {
  label: string;
  icon: string;
  /** Nombre completo para lectores de pantalla, si el texto solo no se explica. */
  ariaLabel?: string;
  /** Hay algo por hacer: enciende el punto de la foto y se anuncia con este texto. */
  pending: string | null;
  action: () => void;
}

/**
 * El menú es de todos los paneles y no conoce los módulos: el que tenga algo
 * que ofrecer lo publica aquí y lo retira al irse. Vacío, el menú no cambia.
 */
@Injectable({ providedIn: 'root' })
export class UserMenuShortcutService {
  readonly shortcut = signal<UserMenuShortcut | null>(null);
}
