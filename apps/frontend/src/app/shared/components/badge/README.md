# Badge

Etiqueta pequena para estados, categorias o contadores.

## Uso

```html
<app-badge variant="success">Activo</app-badge>
<app-badge variant="error" size="md">Inactivo</app-badge>
<app-badge variant="warning">Pendiente</app-badge>
<app-badge variant="neutral">Borrador</app-badge>
<app-badge variant="primary">Nuevo</app-badge>
```

## Inputs

| Input     | Tipo           | Default   | Descripcion                                                   |
| --------- | -------------- | --------- | ------------------------------------------------------------- |
| `variant` | `BadgeVariant` | `neutral` | Variante: `success`, `neutral`, `error`, `primary`, `warning` |
| `size`    | `BadgeSize`    | `sm`      | Tamaño: `xsm`, `sm`, `md`                                    |

## Importante

- Las variantes sólidas leen tokens del tema (gray/green/red/blue/amber remapeados en `tailwind.config.js`): cambian con el tema oscuro, cumplen contraste AA y no dependen del color de marca. En oscuro, `neutral` sube a `gray-300` para no fundirse con la superficie de la tarjeta.
- Estados de orden, KDS, Producción y agenda: no elijas la variante a mano; usa `shared/utils/status-tone.util.ts` (un color fijo por estado en toda la plataforma, QUI-1014).
- Es un componente de solo presentacion (no tiene outputs)
- El contenido se pasa como ng-content
