# «Atrás» vuelve a la pantalla anterior real (QUI-1374)
Objetivo: un solo comportamiento de «Atrás» en todo el panel. Rama `todo/qui-1374`, un PR a `develop`. Tests: karma con `--include`, siempre con `heavy-lock.sh`.

## Specs
Historia: Como usuario del panel, quiero que el botón «Atrás» me devuelva a la pantalla de donde vine, para no perder el hilo de lo que estaba haciendo.
- S1. «Atrás» vuelve a la pantalla anterior real, con sus filtros y su posición. Varias veces recorre el camino sin dar vueltas.
- S2. Pestañas, filtros y ventanas de la misma pantalla no cuentan como otra pantalla.
- S3. Un formulario guardado o cancelado no se vuelve a abrir.
- S4. Sin pantalla anterior, va al módulo padre. Recargar conserva el camino; cambiar de tienda, entorno o usuario lo borra.
- S5. El aviso de cambios sin guardar sigue saliendo y quedarse no daña el camino. El «atrás» del navegador se combina bien.
- S6. Un destino explícito (`return_to`, `returnTo`, `returnUrl`) manda.
- S7. Fuera de alcance: tienda en línea, `apps/mobile`, pasos de procesos y ventanas.

Crítico: `shared/services/panel-history.service.ts` (nuevo), `sticky-header`, los tres layouts del panel. Reutiliza `UnsavedWorkService` para saber si se guardó.

## Tasks
- [x] T1 (S1-S6) servicio y pruebas. Inline.
- [x] T2 (S1, S6) encabezado compartido y layouts. Inline.
- [x] T3 (S1) botones propios unidos al servicio. Inline.

## Log
- L1: se mueve por el historial del navegador con el salto exacto, no con `history.back()`; así el botón del celular y el del panel comparten camino.
- L2: un formulario abierto y dejado sin guardar hacia otra pantalla distinta de la que lo abrió sigue contando como pantalla anterior.
- L3: los botones que nombran un sitio («Volver a Comercios») siguen yendo a ese sitio; los demás dicen «Volver».
- L4 (corrección 1): «Devoluciones y cancelaciones» guarda período, filtros, pestaña y página en la URL. «Cuentas» y «Lista de producción» pasan a «Volver» (T41); solo «Habilitaciones» y «Volver a <carpeta>» nombran su destino, porque suben un nivel dentro del módulo.
- L5 (corrección 1): los envíos que solo validan o previsualizan no cuentan como guardado; Aliado y Organización se registran como entornos distintos.
