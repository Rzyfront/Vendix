# ScrollableTabs

Tabs horizontales con scroll lateral cuando el contenido excede el ancho del contenedor. Flechas de navegacion izquierda/derecha y auto-scroll a la tab activa.

## Cuándo usarlo (solo capa 4)

Jerarquía de navegación: 1 módulo (sidebar) → 2 submódulo (sidebar) → 3 subvistas de una vista (tabs de `app-sticky-header`) → **4 subvistas dentro de una tab (este componente)**.

- Úsalo solo dentro del contenido de una tab del sticky header.
- No lo uses como primera fila de tabs de una vista: eso es capa 3 y va en `app-sticky-header` (`[tabs]`). Si la vista no tiene sticky header, agrégalo.
- Nada por debajo de la capa 4.

## Uso

```typescript
tabs: ScrollableTab[] = [
  { id: 'all', label: 'Todos' },
  { id: 'active', label: 'Activos', icon: 'check-circle' },
  { id: 'pending', label: 'Pendientes' },
  { id: 'archived', label: 'Archivados' },
];
```

```html
<app-scrollable-tabs [tabs]="tabs" [activeTab]="currentTab" size="md" ariaLabel="Filtros de productos" (tabChange)="currentTab = $event"> </app-scrollable-tabs>
```

## Inputs

| Input     | Tipo              | Default     | Descripcion                          |
| --------- | ----------------- | ----------- | ------------------------------------ |
| tabs      | ScrollableTab[]   | (requerido) | Lista de tabs (ver interfaz)         |
| activeTab | string            | (requerido) | ID de la tab activa                  |
| size      | ScrollableTabSize | 'md'        | Tamano: 'xs' \| 'sm' \| 'md' \| 'lg' |
| ariaLabel | string            | 'Tabs'      | Etiqueta ARIA para accesibilidad     |
| panelId   | string \| null    | null        | Id del panel que controlan las tabs. Activa el patrón WAI-ARIA de pestañas: roles `tablist`/`tab`, `aria-selected`, `aria-controls`, solo la tab activa en el orden de Tab y flechas (circulares), Inicio y Fin. El panel usa `aria-labelledby` con `tabElementId(activeTab)`. |
| tabTestIdPrefix | string \| null | null    | `data-testid` de cada tab: prefijo + id |
| extraActiveTabs | string[]    | []          | Ids que también se ven activos, para una fila que combina dos filtros (p. ej. naturaleza + una categoría en Productos). Teclado y roles de `tablist` siguen a `activeTab`; sin `panelId`, `aria-pressed` anuncia cada tab activa. |

## Outputs

| Output    | Tipo         | Descripcion                  |
| --------- | ------------ | ---------------------------- |
| tabChange | EventEmitter | Emite el ID de la tab seleccionada |

## Interfaces

```typescript
interface ScrollableTab {
  id: string;
  label: string;
  icon?: string; // Nombre del icono de Lucide
  dividerBefore?: boolean; // Línea fina antes de la tab: separa grupos en la misma fila
  truncate?: boolean; // Corta una etiqueta larga con «…» (máx. 12rem); el nombre completo va en el title
}

type ScrollableTabSize = "xs" | "sm" | "md" | "lg";
```

## Importante

- Sin `panelId`, cada botón lleva `aria-pressed` (`true` si está activo, incluidas las de `extraActiveTabs`): el lector de pantalla anuncia qué filtro está puesto.
- Las flechas de scroll se muestran/ocultan automáticamente segun el overflow (via `ResizeObserver`, y un `MutationObserver` para tabs que llegan o cambian después del primer render).
- El contenido proyectado (`<ng-content>`) va al final de la fila, dentro del scroll: sirve para un esqueleto de carga o un botón de reintento.
- Al cambiar `activeTab`, se hace auto-scroll para traer la tab activa a la vista (`scrollIntoView`).
- El scroll lateral usa `scrollBy` con 75% del ancho visible del contenedor.
- El tamano afecta tanto a las tabs como a las flechas de navegacion.
- Ver plantilla en `scrollable-tabs.component.html` y estilos en `scrollable-tabs.component.scss`.
