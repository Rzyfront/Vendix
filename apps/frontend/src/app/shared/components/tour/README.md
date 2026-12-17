# app-tour-modal

Tour guiado con efecto spotlight que resalta elementos de la interfaz y muestra tooltips informativos. Soporta desktop y mobile con disenos diferenciados.

El unico recorrido vigente es el de Vex (`configs/vex-tour.config.ts`): sale en la primera visita a `/admin/vex` y se repite desde su ayuda. Las guias de primera venta y de tienda en linea se retiraron (QUI-1282).

## Uso

```html
<app-tour-modal [(isOpen)]="tour_open" [tourConfig]="tourConfig" (completed)="onTourComplete()" (skipped)="onTourSkipped()"> </app-tour-modal>
```

## Inputs

| Input        | Tipo         | Default           | Descripcion                     |
| ------------ | ------------ | ----------------- | ------------------------------- |
| `isOpen`     | `boolean`    | `false`           | Controla apertura del tour      |
| `tourConfig` | `TourConfig` | requerido         | Configuracion de pasos del tour |

## Outputs

| Output         | Tipo                    | Descripcion                           |
| -------------- | ----------------------- | ------------------------------------- |
| `isOpenChange` | `EventEmitter<boolean>` | Emite false al cerrar                 |
| `completed`    | `void`                  | Emite al completar todos los pasos    |
| `skipped`      | `void`                  | Emite cuando el usuario salta el tour |

## Configuracion de Pasos

```typescript
interface TourStep {
  id: string;
  title: string;
  description: string;
  target?: string; // Selector CSS generico
  targetMobile?: string; // Selector para mobile
  targetDesktop?: string; // Selector para desktop
  autoAdvanceTarget?: string; // Click automatico para avanzar
  beforeShow?: () => Promise<void>; // Hook antes de mostrar
  beforeNext?: () => Promise<boolean>; // Hook de validacion
}
```

## Importante

- `TourService` persiste el estado de tours completados/saltados.
- En mobile, el tooltip es compact y se puede minimizar para no bloquear contenido.
- `waitForElement()` hasta 8s para esperar que elementos dinamicos aparezcan en el DOM.
- MutationObserver y ResizeObserver para reposicionar el spotlight ante cambios del DOM.
- El overlay del spotlight usa `box-shadow` con `9999px` de spread para oscurecer todo excepto el elemento resaltado.
- Click listener en fase de captura para detectar clicks antes que otros componentes.
- Ningun agente lista, abre ni reinicia recorridos.
