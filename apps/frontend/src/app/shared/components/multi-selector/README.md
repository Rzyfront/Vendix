# MultiSelector

Selector multiple con dropdown, chips de seleccion y busqueda integrada.

## Uso

```html
<app-multi-selector label="Categorias" [options]="categoryOptions" [(ngModel)]="selectedCategories" placeholder="Seleccionar categorias..."></app-multi-selector>

<!-- Con validacion -->
<app-multi-selector label="Etiquetas" [options]="tagOptions" [control]="form.get('tags')" [required]="true"></app-multi-selector>
```

## Inputs

| Input          | Tipo                    | Default            | Descripcion                  |
| -------------- | ----------------------- | ------------------ | ---------------------------- |
| `label`        | `string`                | `''`               | Etiqueta del campo           |
| `placeholder`  | `string`                | `'Seleccionar...'` | Texto placeholder            |
| `helpText`     | `string`                | `''`               | Texto de ayuda               |
| `errorText`    | `string`                | `''`               | Mensaje de error             |
| `required`     | `boolean`               | `false`            | Campo requerido              |
| `disabled`     | `boolean`               | `false`            | Deshabilita el selector      |
| `size`         | `MultiSelectorSize`     | `md`               | Tamanio: `sm`, `md`, `lg`    |
| `styleVariant` | `FormStyleVariant`      | `modern`           | Estilo: `modern` o `classic` |
| `options`      | `MultiSelectorOption[]` | `[]`               | Lista de opciones            |
| `ariaLabel`    | `string`                | `''`               | Nombre accesible sin `label` |
| `searchPlaceholder` | `string`           | `'Buscar...'`      | Texto del buscador           |
| `maxSelected`  | `number`                | `0`                | Tope de elegidas (0 = sin tope) |

## MultiSelectorOption

```typescript
interface MultiSelectorOption {
  value: string | number;
  label: string;
  disabled?: boolean;
  description?: string;
  detail?: string; // segunda línea, también buscable
  chipLabel?: string; // texto del chip si `label` no basta
  icon?: string;
}
```

## Outputs

| Output        | Tipo                                 | Descripcion                          |
| ------------- | ------------------------------------ | ------------------------------------ |
| `valueChange` | `EventEmitter<(string \| number)[]>` | Emite array de valores seleccionados |
| `searchChange` | `string`                             | Texto buscado, para completar `options` desde el servidor |

## Importante

- Implementa `ControlValueAccessor` para integracion con Reactive Forms
- El dropdown se cierra automáticamente al hacer clic fuera
- Incluye input de busqueda con filtro en tiempo real
- Las chips muestran las opciones seleccionadas y permiten eliminarlas individualmente
- La búsqueda ignora tildes y mayúsculas. Las listas largas se pintan de a 100 opciones y crecen al desplazarse.
- Teclado: al abrir, el foco va al buscador; flechas para moverse, Enter para marcar o quitar, Esc cierra solo el panel.
