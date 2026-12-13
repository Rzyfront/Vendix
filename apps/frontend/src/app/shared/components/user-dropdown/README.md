# user-dropdown

Dropdown de usuario con cuatro opciones: «Mi perfil», «Pantalla completa», «Administrar organización / Ir a tienda» (según el entorno) y «Cerrar sesión». Se integra con servicios de contexto y facade de autenticacion.

«Mi perfil» es la única opción de configuración del usuario: perfil, notificaciones y preferencias son pestañas de esa vista (`../my-profile/my-profile-sections.ts`). Una configuración nueva del usuario se agrega como sección ahí, nunca como opción nueva del menú.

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
- Badge "nuevos modulos" aparece cuando `authFacade.hasNewModules$` es true; el contador va en «Mi perfil» (se activan en la pestaña Preferencias)
- Refresca `default_panel_ui` desde la API al abrir para detectar modulos nuevos
- Menu de opciones con `condition` dinamico (solo muestra "Pantalla completa" o "Salir de pantalla completa" segun estado)
- Cambio de entorno via `EnvironmentSwitchService.performEnvironmentSwitch('ORG_ADMIN'|'STORE_ADMIN', slug?)`
- Click fuera o `Escape` cierra el dropdown
- Desktop: trigger completo con avatar, nombre y rol. Mobile: solo avatar
