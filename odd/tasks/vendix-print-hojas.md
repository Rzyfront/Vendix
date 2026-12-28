# Vendix Print imprime hojas carta y media carta (QUI-1455)

## Specs

**Historia.** Como dueño de una tienda con impresora de hojas, quiero que cotizaciones, facturas y remisiones salgan directo por esa impresora, para no ver el cuadro de impresión del navegador.

- **S1.** En Configuración → Plantillas → Impresoras, una impresora de Windows se marca como «Hojas». Una de red (IP) no.
- **S2.** Se le asignan cotizaciones, órdenes de compra, facturas electrónicas en carta, guías de ruta, remisiones y certificados de retención. Una de rollo no sirve para un documento de hoja, ni al contrario.
- **S3.** Tamaño, márgenes y orientación son los de la plantilla (Configuración → Plantillas), la misma de la vista previa.
- **S4.** Una cotización de tres páginas sale completa: sin renglones cortados y con el encabezado de la tabla en cada página.
- **S5.** Sin impresora asignada, o si la plantilla no corresponde a la impresora, todo sigue por el navegador.
- **S6.** Si falla, avisa y ofrece «Imprimir desde el navegador», sin que salga dos veces.

**Decisiones.** No hay migración: hojas = ancho de papel de la impresora mayor de 120 mm. El contrato v1 con la app instalada solo se amplía (`apps/print/contrato-v1-hojas.json`). Los certificados los arma la pantalla y piden el permiso de retenciones.

**Archivos críticos.** `apps/backend/src/domains/store/vendix-print/`, `apps/print/crates/`, `apps/frontend/src/app/shared/services/{print,vendix-print}/`, `.../store/tools/vendix-print/`.

## Tasks

- [x] T1 Servidor: tipo de papel, reglas, cola y contrato (S1–S6)
- [x] T2 App de Windows 1.1 y sus pruebas en GitHub (S3, S4, S6)
- [x] T3 Pantallas (S1, S2, S5, S6)

## Log


- 2026-12-28: servidor, app 1.1, pantallas y guías hechos. Las pruebas corren en GitHub (PR #2352).
- 2026-12-28, revisión r1: la guía de ruta sale con paradas, cobros, vehículo, conductor y artículos (los mismos datos y cuentas del PDF, en `dispatch-routes/utils/route-sheet.util.ts`); la remisión de fábrica trae número, fecha, cliente, dirección y quién la lleva; una regla de un área borrada ya no estorba; todas las copias comparten un límite de nueve minutos.
- 2026-12-28, revisión r2: la guía de ruta dice la tienda, su NIT, su logo y «Guía de ruta»; cada trabajo de la lista trae el papel con el que se armó, y con ese se ofrecen las impresoras y «Reintentar»; «Imprimir ruta» muestra que está trabajando.
- Falta: probar en papel con una impresora de hojas real (`apps/print/PRUEBA.md`, punto 7).
