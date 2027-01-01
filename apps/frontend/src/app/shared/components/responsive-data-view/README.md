# ResponsiveDataView

Wrapper responsivo que muestra `app-table` en desktop (>=768px) y `app-item-list` en mobile (<768px).

## Uso

```html
<app-responsive-data-view [data]="items" [columns]="columns" [cardConfig]="cardConfig" [actions]="actions" [loading]="loading" emptyMessage="No hay productos" (sort)="onSort($event)" (rowClick)="onRowClick($event)"></app-responsive-data-view>
```

## Inputs

### Data

| Input  | Tipo    | Default | Descripcion        |
| ------ | ------- | ------- | ------------------ |
| `data` | `any[]` | `[]`    | Array de elementos |

### Table

| Input        | Tipo            | Default | Descripcion               |
| ------------ | --------------- | ------- | ------------------------- |
| `columns`    | `TableColumn[]` | `[]`    | Columnas de la tabla      |
| `tableSize`  | `TableSize`     | `md`    | Tamanio: `sm`, `md`, `lg` |
| `showHeader` | `boolean`       | `true`  | Mostrar header de tabla   |
| `striped`    | `boolean`       | `false` | Filas alternadas          |
| `hoverable`  | `boolean`       | `true`  | Hover en filas            |
| `bordered`   | `boolean`       | `false` | Bordes en tabla           |
| `compact`    | `boolean`       | `false` | Modo compacto             |
| `sortable`   | `boolean`       | `false` | Habilitar ordenamiento    |

### Item List

| Input          | Tipo                 | Default | Descripcion               |
| -------------- | -------------------- | ------- | ------------------------- |
| `cardConfig`   | `ItemListCardConfig` | -       | Configuracion de tarjetas |
| `itemListSize` | `ItemListSize`       | `md`    | Tamanio de items          |
| `emptyIcon`    | `string`             | `inbox` | Icono vacio               |

### Shared

| Input          | Tipo            | Default                      | Descripcion       |
| -------------- | --------------- | ---------------------------- | ----------------- |
| `actions`      | `TableAction[]` | -                            | Acciones por fila para tabla y, por defecto, tarjetas |
| `mobileActions` | `TableAction[]` | `actions`                    | Acciones opcionales exclusivas de tarjetas móviles; la tabla conserva `actions` |
| `actionsDisplay` | `'buttons' \| 'dropdown'` | `'dropdown'` | Un solo boton «⋯» con menu por fila; en tarjetas, si solo hay una accion, boton directo |
| `mobileDirectActionsCount` | `number` | `2`                     | Solo con `actionsDisplay="buttons"`: acciones directas antes del menú «⋯» en tarjetas móviles |
| `loading`      | `boolean`       | `false`                      | Estado de carga   |
| `emptyMessage` | `string`        | `'No hay datos disponibles'` | Mensaje vacio     |
| `rowLabelKey`  | `string \| null` | `null`                       | Clave que nombra la fila/tarjeta en el `aria-label` de los botones de accion (a11y). Se pasa igual a `app-table` y a `app-item-list` |

### Empty State

| Input                   | Tipo      | Default | Descripcion                   |
| ----------------------- | --------- | ------- | ----------------------------- |
| `emptyTitle`            | `string`  | -       | Titulo del estado vacio       |
| `emptyDescription`      | `string`  | -       | Descripcion del estado vacio  |
| `emptyActionText`       | `string`  | -       | Texto del boton de accion     |
| `emptyActionIcon`       | `string`  | -       | Icono del boton de accion     |
| `showEmptyAction`       | `boolean` | `false` | Mostrar boton de accion       |
| `showEmptyClearFilters` | `boolean` | `false` | Mostrar boton limpiar filtros |
| `showEmptyRefresh`      | `boolean` | `false` | Mostrar boton actualizar      |

## Outputs

| Output                   | Tipo                                  | Descripcion                     |
| ------------------------ | ------------------------------------- | ------------------------------- |
| `sort`                   | `EventEmitter<{ column, direction }>` | Ordenamiento de columna         |
| `rowClick`               | `EventEmitter<any>`                   | Click en fila/item              |
| `actionClick`            | `EventEmitter<{ action, item }>`      | Click en accion                 |
| `emptyActionClick`       | `EventEmitter<void>`                  | Click en accion de estado vacio |
| `emptyClearFiltersClick` | `EventEmitter<void>`                  | Click en limpiar filtros        |
| `emptyRefreshClick`      | `EventEmitter<void>`                  | Click en actualizar             |

## Action Variants

Las acciones (`TableAction[]`) se renderizan en un menu «⋯» por fila (ver README de `table`). En el menu solo `danger` cambia el color; los demas variants aplican al boton directo de la tarjeta y al modo `buttons`. Todos usan tokens CSS del tema.

| Variant     | Token CSS               | Color          |
| ----------- | ----------------------- | -------------- |
| `ghost`     | `--color-text-secondary`| Gris (default) |
| `primary`   | `--color-primary`       | Color del tema  |
| `secondary` | `--color-text-primary`  | Neutro          |
| `success`   | `--color-success`       | Verde           |
| `danger`    | `--color-error`         | Rojo            |
| `warning`   | `--color-warning`       | Naranja         |
| `info`      | `--color-info`          | Azul            |
| `gaming`    | `--color-gaming`        | Violeta         |
| `royal`     | `--color-royal`         | Dorado/ambar    |
| `muted`     | `--color-muted`         | Gris sutil      |

`variant` acepta un string estatico o una funcion `(item) => string` para color dinamico por fila:

```typescript
actions: TableAction[] = [
  { label: 'Ver', icon: 'eye', variant: 'info', action: (item) => this.view(item) },
  { label: 'Eliminar', icon: 'trash', variant: 'danger', action: (item) => this.delete(item) },
  {
    label: (item) => (item.is_active ? 'Desactivar' : 'Activar'),
    variant: (item) => (item.is_active ? 'success' : 'muted'),
    action: (item) => this.toggle(item),
  },
];
```

> En desktop: un boton «⋯» por fila. En mobile: boton circular si la tarjeta tiene una sola accion; si no, «⋯».

## Importante

- Re-exporta `TableColumn`, `TableAction`, `TableSize`, `SortDirection`, `ItemListCardConfig`, `ItemListSize`
- Empty state se comparte entre desktop y mobile
- Requiere que `cardConfig` este correctamente configurado para la vista mobile
