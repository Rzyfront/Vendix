# user-dropdown

Dropdown de usuario con cuatro opciones: «Mi perfil», «Pantalla completa», «Administrar organización / Ir a tienda» (según el entorno) y «Cerrar sesión». Se integra con servicios de contexto y facade de autenticacion.

«Mi perfil» es la única opción de configuración del usuario: abre la vista de la persona, con una sección por tema (`../my-profile/my-profile-sections.ts`). Una configuración nueva del usuario se agrega como sección ahí, nunca como opción nueva del menú.

Única excepción, pedida por Rafael (QUI-1229): la fila **«Tamaño»** con botones − / + y el nombre del nivel. Es un atajo de la misma preferencia de Mi perfil → Apariencia (`preferences.ui_scale`, ver `UiScaleService`): cambia al instante, no cierra el menú y guarda en la cuenta (sin aviso) 400 ms después del último toque; si el guardado falla, vuelve al nivel anterior. − se deshabilita en «Más pequeño» y + en «Grande».

Un módulo del panel puede poner **una** opción debajo de «Mi perfil» con `UserMenuShortcutService` (`user-menu-shortcut.service.ts`), sin que el menú lo importe: publica texto, ícono y acción en `shortcut` y lo deja en `null` al irse. Con `pending`, la foto muestra un punto azul abajo (el naranja de arriba es de módulos nuevos) y el botón lo anuncia. Hoy solo lo usa la asistencia de la tienda (`attendance-host.component.ts`), por pedido de Rafael: se quitó de la cabecera.

## Uso

```html
<!-- En el layout de la app — no requiere configuracion -->
<app-user-dropdown (closeDropdown)="onDropdownClose()"></app-user-dropdown>
```

## Outputs

| Output          | Tipo                 | Descripcion                        |
| --------------- | -------------------- | ---------------------------------- |
| `closeDropdown` | `EventEmitter<void>` | Emite cuando se cierra el dropdown |

## Importante

- No tiene inputs — toda la info viene de `GlobalFacade.userContext$` y `AuthFacade`
- Muestra el nombre completo generado de `first_name + last_name`, email, iniciales y rol
- Badge "nuevos modulos" aparece cuando `authFacade.hasNewModules$` es true; el contador va en «Mi perfil». El aviso dice dónde se activan (Configuración › Equipo y acceso › Usuarios › Gestionar › Módulos) solo a quien puede abrir esa pantalla; a los demás, y fuera del panel de la tienda, solo cuántos hay
- Refresca `default_panel_ui` desde la API al abrir para detectar modulos nuevos
- Menu de opciones con `condition` dinamico (solo muestra "Pantalla completa" o "Salir de pantalla completa" segun estado)
- Cambio de entorno via `EnvironmentSwitchService.performEnvironmentSwitch('ORG_ADMIN'|'STORE_ADMIN', slug?)`
- Click fuera o `Escape` cierra el dropdown; con `Escape`, el foco vuelve a la foto
- Desktop: trigger completo con avatar, nombre y rol. Mobile: solo avatar
