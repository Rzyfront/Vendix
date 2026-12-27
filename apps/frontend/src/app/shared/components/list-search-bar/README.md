# ListSearchBar

Barra de búsqueda modelo de los listados del admin: una sola fila con el buscador a todo el ancho libre y, a su derecha, las opciones, los filtros y los botones de la página. En móvil queda fija (sticky) debajo de lo que ya está fijo arriba, con fondo y sombra suave en los controles; desde `md` es una fila normal con borde inferior, para ir dentro de la card.

## Título: casi nunca (QUI-1352)

El módulo ya muestra su nombre arriba, así que la barra **no lo repite**:

- Lista única del módulo → `label="Recetas"`. No se ve; el lector de pantalla anuncia qué lista es.
- Varias listas en la misma página o una sección dentro de un detalle → `title="Historial de sesiones"`. Se ve, porque ahí sí orienta.

La cantidad no se pierde: si no sale en las tarjetas de estadísticas ni en la paginación, pasa `[total]` e `itemsName` y el buscador dirá «Buscar en 12 recetas…». `app-pagination` se oculta con una sola página: no cuentes con ella para la cantidad.

## Uso

```html
<!-- Listado estándar (stats fijas arriba), dentro de la card -->
<app-list-search-bar
  label="Recetas"
  [total]="totalItems()"
  itemsName="recetas"
  placeholder="Buscar recetas..."
  [searchValue]="searchTerm()"
  [filters]="filterConfigs"
  [filterValues]="filterValues"
  [actions]="dropdownActions"
  [isLoading]="isLoading()"
  (searchChange)="onSearch($event)"
  (filterChange)="onFilterChange($event)"
  (clearAllFilters)="clearFilters()"
  (actionClick)="onActionClick($event)"
/>

<!-- Con un botón propio a la derecha y una nota debajo -->
<app-list-search-bar label="Pagos por validar" (searchChange)="onSearch($event)">
  <app-button barEnd [iconOnlyMobile]="true" ariaLabel="Nuevo pago">Nuevo pago</app-button>
  <p barBelow class="mt-1.5 text-xs text-text-secondary">Primero los más antiguos.</p>
</app-list-search-bar>

<!-- Solo móvil, fuera de la card y debajo de un app-sticky-header sin pestañas -->
@if (isMobile()) {
  <app-list-search-bar offset="header" [desktopRow]="false" ... />
}
```

## Inputs

| Input | Tipo | Default | Descripción |
| --- | --- | --- | --- |
| `label` | `string` | `''` | Nombre de la lista; no se ve, lo lee el lector de pantalla |
| `title` | `string` | `''` | Título visible; solo con varias listas o secciones |
| `placeholder` | `string` | `'Buscar...'` | Texto del buscador |
| `searchLabel` | `string` | `''` | Nombre accesible del buscador; por defecto «lista: placeholder» |
| `total` | `number \| null` | `null` | Cantidad de la lista |
| `itemsName` | `string` | `''` | Plural en minúscula («recetas»); con `total` > 1 muestra «Buscar en N recetas…» |
| `debounceTime` | `number` | `300` | Debounce de `searchChange` (ms) |
| `searchValue` | `string` | `''` | Término actual de la página: una búsqueda restaurada se ve en la caja |
| `offset` | `'stats' \| 'header' \| 'tabs' \| 'header-tabs' \| 'top' \| 'none'` | `'stats'` | Dónde se fija en móvil: bajo stats, bajo sticky-header, con pestañas (sin stats), con pestañas y stats, arriba del todo, o sin fijarse |
| `desktopRow` | `boolean` | `true` | Estilos de fila de escritorio (padding + borde); `false` si solo se muestra en móvil |
| `filters` | `FilterConfig[]` | `[]` | Filtros del menú de opciones |
| `filterValues` | `FilterValues` | `{}` | Valores actuales de los filtros |
| `actions` | `DropdownAction[]` | `[]` | Acciones del menú |
| `singleActionAsMenu` | `boolean` | `false` | Igual que en `app-options-dropdown` |
| `triggerLabel` / `triggerIcon` | `string` / `IconName` | `'Opciones'` / `'plus'` | Botón del menú |
| `isLoading` | `boolean` | `false` | Estado de carga del menú |
| `showOptions` | `boolean` | `true` | Oculta el menú si el listado no tiene filtros ni acciones |

Los filtros se abren siempre en el panel adaptable (`[adaptive]` de `app-options-dropdown`): una, dos o tres columnas según cuántos haya, pantalla completa en celular, chips para quitarlos y búsqueda en las listas largas. Un rango de fechas es UN filtro `date-range` con `calendar: true` (y `withTime: true` si el servidor filtra por hora), no dos filtros `date`.

## Espacios para contenido propio

Por defecto (entre el buscador y las opciones), `barStart` (a la izquierda del buscador), `barEnd` (después de las opciones) y `barBelow` (línea propia debajo). Dentro de un `@if` deja **un solo** elemento raíz: con más de uno, Angular lo manda al espacio por defecto.

En móvil la barra es de una fila: usa `iconOnlyMobile` con `ariaLabel` en los botones. Solo salta de línea si la página agrega campos que no caben.

## Outputs

`searchChange` (string, con debounce), `termChange` (string, en cada tecla), `searchClear`, `filterChange` (FilterValues), `clearAllFilters`, `actionClick` (string).

## Métodos

Con `viewChild(ListSearchBarComponent)`:

- `clearSearch()` vacía la caja desde la página (por ejemplo, el «Limpiar filtros» de un estado vacío) y emite `searchChange('')`. Limpiar solo el término de la página dejaría el texto viejo en pantalla.
- `setSearch(term)` muestra un término que cambió fuera de la caja (por ejemplo, en la URL).
