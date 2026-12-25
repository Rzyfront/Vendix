# ModuleCard

Tarjeta contraíble de un módulo o de un grupo de permisos: agarre, ícono, nombre, descripción, píldora, control a la derecha y flecha. No guarda orden ni encendido: eso es de la pantalla que la usa.

```html
<!-- Módulos, con orden -->
<div cdkDropList (cdkDropListDropped)="drop($event)">
  @for (module of modules(); track module.key) {
    <app-module-card
      cdkDrag
      draggable
      expandable
      [label]="module.label"
      [icon]="module.icon"
      [description]="module.description"
      pill="8 de 9"
      [off]="!isOn(module)"
      (moved)="move(module, $event)"
    >
      <app-toggle slot="control" [checked]="isOn(module)" [ariaLabel]="module.label" />
      @for (child of module.children; track child.key) {
        <app-module-card compact [label]="child.label">
          <app-toggle slot="control" [ariaLabel]="child.label" />
        </app-module-card>
      }
    </app-module-card>
  }
</div>

<!-- Permisos -->
<app-module-card variant="permissions" expandable label="Órdenes" icon="shopping-cart" pill="3 de 12">
  …
</app-module-card>
```

| Input | Tipo | Default | Descripción |
| --- | --- | --- | --- |
| `label` | string (requerido) | | Nombre |
| `icon` | string | | Ícono del registro |
| `description` | string | `''` | Una línea, se corta con puntos |
| `pill` | string | `''` | Conteo corto; en el teléfono baja a la línea de la descripción |
| `pillUnit` | string | `''` | Qué cuenta la píldora; en el teléfono se lee «8 de 9 submódulos» |
| `variant` | `'modules' \| 'permissions'` | `'modules'` | Color del negocio o índigo de permisos |
| `off` | boolean | `false` | Aspecto apagado |
| `compact` | boolean | `false` | Fila de submódulo, sin ícono ni contenido |
| `draggable` | boolean | `false` | Muestra el agarre |
| `expandable` | boolean | `false` | Muestra la flecha y permite abrir |
| `expanded` | boolean (two-way) | `false` | Abierta |

`(moved)` emite `up`, `down`, `first` o `last` cuando se usan las flechas, Inicio o Fin sobre el agarre; la pantalla mueve la entrada en su lista y el foco vuelve solo al agarre.

Slots: `[slot=control]` (interruptor, no abre la tarjeta), `[slot=below]` (siempre a la vista bajo el nombre, también con `compact`) y el contenido (cuadrícula de 2 columnas en módulos y 3 en permisos; 1 en el teléfono).

Si los submódulos también se ordenan, van dentro de su propio `cdkDropList` (`cdkDropListOrientation="mixed"`) con `grid-column: 1 / -1` y su cuadrícula de 2 columnas: así lo hace `app-panel-cards`, que ya trae buscador, teclado, anuncio al lector de pantalla y vista previa. Úsalo antes de armar otra lista.

Nombres, íconos y descripciones de los módulos: `PANEL_CATALOG` en `shared/constants/panel-catalog.constant.ts`. El orden: `core/utils/panel-order.util.ts`; se guarda con `PanelOrderService`.
