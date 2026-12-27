# OptionsDropdown

Dropdown avanzado que combina filtros (selector, multi-selector) y acciones. Soporta debounce en cambios de filtro y cuenta de filtros activos.

## Uso

```typescript
import { FilterConfig, DropdownAction } from './options-dropdown.interfaces';

filters: FilterConfig[] = [
  {
    key: 'status',
    label: 'Estado',
    type: 'selector',
    options: [
      { label: 'Activo', value: 'active' },
      { label: 'Inactivo', value: 'inactive' },
    ],
  },
  {
    key: 'categories',
    label: 'Categorias',
    type: 'multi-select',
    options: [
      { label: 'Electronica', value: 'electronics' },
      { label: 'Ropa', value: 'clothing' },
    ],
  },
];

actions: DropdownAction[] = [
  { id: 'export', label: 'Exportar CSV', icon: 'download' },
  { id: 'print', label: 'Imprimir', icon: 'printer' },
];
```

```html
<app-options-dropdown [filters]="filters" [actions]="actions" [filterValues]="filterValues" triggerLabel="Filtros" triggerIcon="sliders-horizontal" [debounceMs]="350" [isLoading]="false" (filterChange)="onFilterChange($event)" (actionClick)="onAction($event)" (clearAllFilters)="onClearAll()"> </app-options-dropdown>
```

## Una sola acción

Con **una sola** acción el componente no abre un menú: muestra un botón con el icono y el texto de esa acción y la ejecuta al hacer clic (`actionClick` emite su `action`). Con dos o más acciones vuelve al menú "Acciones". El botón respeta `disabled` y el `variant` de la acción (`primary` con tinte de marca, `destructive` en rojo). Si las acciones bajan a una con el menú abierto, el menú se cierra. Es dinámico: si `actions` es un `computed` (por ejemplo, filtrado por permisos), el componente cambia solo de modo. No hace falta nada en el padre.

Para conservar el menú aunque haya una sola acción, pasa `[singleActionAsMenu]="true"`: el trigger sigue siendo "Acciones" con chevron y la acción aparece dentro del menú desplegable. Es opt-in (default `false`); úsalo cuando el encabezado deba quedar limpio y la acción no merezca un botón propio (por ejemplo, "Plantillas de etapas" en el Pipeline CRM).

```html
<app-options-dropdown [actions]="actions()" [singleActionAsMenu]="true" (actionClick)="onAction($event)"></app-options-dropdown>
```

## Filtros prearmados

`order-filter.preset.ts` — orden alfabético reutilizable para cualquier vista
que use este componente:

```typescript
import { buildAlphabeticalOrderFilter } from '@shared/components/options-dropdown';

filters: FilterConfig[] = [buildAlphabeticalOrderFilter('order')];
```

Emite `'asc' | 'desc' | null` en la key indicada (`A → Z` / `Z → A`). El padre
decide qué ordenar con ese valor.

## Inputs

| Input        | Tipo             | Default              | Descripcion                           |
| ------------ | ---------------- | -------------------- | ------------------------------------- |
| filters      | FilterConfig[]   | []                   | Configuracion de cada filtro          |
| actions      | DropdownAction[] | []                   | Acciones disponibles en el dropdown (ver "Una sola acción") |
| filterValues | FilterValues     | {}                   | Valores actuales de los filtros       |
| title        | string           | 'Opciones'           | Titulo en el header del dropdown      |
| triggerLabel | string           | 'Opciones'           | Texto del boton trigger               |
| triggerIcon  | IconName         | 'sliders-horizontal' | Icono del boton trigger               |
| debounceMs   | number           | 350                  | Milisegundos de debounce para cambios |
| isLoading    | boolean          | false                | Estado de carga                       |
| singleActionAsMenu | boolean    | false                | Con una sola acción, la muestra dentro del menú "Acciones" (ver "Una sola acción") |
| panelFit     | boolean          | false                | Bajo 1024 px, si el panel no cabe a la derecha de los botones, se ancla a su borde derecho y limita su ancho al viewport (usado en reportes, QUI-853) |
| adaptive     | boolean          | false                | Panel de filtros que se acomoda: una columna con hasta 3 filtros, dos hasta 6 y tres con más; pantalla completa en celular; filtros activos visibles y removibles uno a uno; búsqueda en selects con más de 8 opciones. Usa la capa superior del navegador, así que ningún contenedor lo recorta. Usado en Reportes y Analíticas (QUI-1353, QUI-1354) |

`FilterConfig` de tipo `date-range` acepta `calendar` (calendario de rango), `withTime` (hora inicial y final) y `calendarNote` (aclaración visible). Un filtro opcional (`emptyWhenUnset`) acepta sólo «Desde» o sólo «Hasta»: el extremo que falta llega en `null` y no limita; `requireBothEnds` lo impide donde la consulta necesita los dos. `searchable` fuerza o apaga la búsqueda de un `select`.

## Outputs

| Output          | Tipo         | Descripcion                               |
| --------------- | ------------ | ----------------------------------------- |
| filterChange    | EventEmitter | Emite valores de filtro (tras debounce)   |
| actionClick     | EventEmitter | Emite el `id` de la accion seleccionada   |
| clearAllFilters | EventEmitter | Emite al hacer click en "Limpiar filtros" |

## Interfaces

```typescript
// options-dropdown.interfaces.ts
interface FilterConfig {
  key: string;
  label: string;
  type: "selector" | "multi-select" | "date-range" | "search";
  options?: { label: string; value: string }[];
  // ...
}

interface DropdownAction {
  id: string;
  label: string;
  icon?: IconName;
  // ...
}

type FilterValues = Record<string, string | string[] | null>;
```

## Importante

- `clearAllFilters` solo emite; el padre es responsable de resetear `filterValues` a los valores por defecto.
- El contador de filtros activos (`activeFiltersCount`) se muestra en el trigger cuando es mayor a 0.
- `filterChange` se emite con debounce; `clearFilter` (por filtro individual) emite inmediatamente.
- El dropdown se cierra al hacer clic fuera (`document:click`) y con Escape.
- Depende de `SelectorComponent` y `MultiSelectorComponent`.
