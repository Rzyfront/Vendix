# app-settings-modal

Configuracion de usuario (pestaña **Preferencias** de «Mi perfil»). Permite seleccionar tipo de aplicacion, tema visual y configurar la visibilidad de modulos del panel sidebar.

Ya no es un modal propio: se incrusta como pestaña en `<app-my-profile-modal>` (ver `../my-profile/my-profile-sections.ts`). Carga sus datos en `ngOnInit`, cada vez que se muestra la pestaña.

## Uso

```html
<app-settings-modal (closeRequested)="close()"></app-settings-modal>
```

## Outputs

| Output           | Tipo   | Descripcion                                              |
| ---------------- | ------ | -------------------------------------------------------- |
| `closeRequested` | `void` | Pide al host cerrar «Mi perfil» (Cerrar/Cancelar, o tras guardar en Preferencias) |

## Secciones Principales

1. **Tipo de Aplicacion**: ORG_ADMIN (multi-tienda) o STORE_ADMIN (tienda unica).
2. **Preferencias**: los dos ejes del tema — **Modo** (claro / oscuro / sistema) y **Estilo** (default / aura / glass / monocromo). Cada swatch de estilo replica la receta real del preset; no son colores decorativos.
   También **Tamaño de la interfaz** (`preferences.ui_scale`): Más pequeño (75 %), Compacto (80 %, por defecto), Mediano (90 %), Normal (100 %, el tamaño de antes) y Grande (110 %); el antiguo «Muy grande» guardado se lee como Grande. Mismo valor que el atajo − / + del menú del usuario, con vista previa inmediata y «Restablecer». Lo pinta `UiScaleService` solo dentro de los paneles internos; ver `src/styles/ui-scale.scss`.
   Debajo, **Lectura y listas** (`app-my-profile-reading`, QUI-1395): registros por página, lista compacta, hora de 12 o 24, contraste y movimiento. Guarda sola en `config.reading` con `PATCH /auth/reading-preferences`, sin pasar por el botón de este formulario.
3. **Modulos del Panel**: toggles de visibilidad por modulo. Los modulos con hijos se sincronizan (padre toggle = hijos toggles).

## Importante

- El cambio de tipo de aplicacion solo es posible para owners/admins.
- La configuracion de modulos (`panel_ui`) se guarda en la settings del usuario via `AuthFacade.updateUserSettings()`.
- `hasModuleError()` valida que al menos un modulo este habilitado en el app type actual.
- El modal hace merge profundo de la config existente antes de guardar, preservando valores no editados.
- Los cuatro estilos estan activos (Aura y Glass ya no son "Proximamente").
- El swatch de "Default" es `.bg-surface`, asi que caia en las listas de superficie de Aura y Glass y se pintaba con el preset ACTIVO en vez del que representa. Lo protege la regla `.theme-preview.bg-surface` al final de la seccion de presets en `styles.scss`.
- Para cuentas SINGLE_STORE muestra el banner de upgrade a organizacion.
