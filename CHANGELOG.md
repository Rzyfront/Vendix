# Changelog

Notas de cada release `develop → main`, una historia de usuario por unidad.
El detalle técnico vive en el PR del release y en los PR de cada unidad.

## 2026-12-05 · Vendix Factura API, suite fiscal y contable, Vex fiscal

PR #1662 (`develop → main`), mergeado el 2026-12-06. Trae 31 migraciones nuevas,
todas aditivas; ninguna borra datos.

| Unidad | Historia de usuario |
|---|---|
| Núcleo y salud | Como equipo de Vendix, quiero que `/api/health` sea público solo con el estado y que el detalle pida un token, y que los errores de base respondan 409/404 claros, para no exponer datos internos ni devolver 500 por un duplicado. |
| Vendix Factura API (`/v1`) | Como aliado que integra su software, quiero emitir documentos electrónicos por API con llaves, webhooks firmados y la suscripción al plan de API, para facturar desde mi sistema y enterarme al instante del estado DIAN. |
| DIAN y fiscal | Como contador de un comercio, quiero asignar resoluciones por establecimiento, retenciones tardías y eventos RADIAN, para emitir sin saltos de consecutivo y cumplir con la DIAN. |
| Contabilidad y exógena | Como contador, quiero configurar los formatos de exógena por año sobre la plantilla oficial y generar cada versión aparte, para presentar a la DIAN con soporte de qué cambió. |
| Nómina, PILA y centros de costo | Como responsable de nómina, quiero centros de costo por tienda y liquidaciones con los cálculos de ley, para que la nómina y sus asientos queden por centro. |
| POS, órdenes, inventario y reservas | Como cajero o recepcionista, quiero que el POS, las reservas y la caja sigan igual con las correcciones del release, para vender y agendar sin cambios de flujo. |
| Vex fiscal | Como administrador, quiero pedirle a Vex consultas y reportes fiscales, de nómina y de centros de costo, para resolver dudas sin navegar cada módulo. |
| Panel de tienda | Como administrador de tienda, quiero el «Asistente fiscal» en el menú y las pantallas fiscales nuevas, para activar y operar la facturación electrónica en un solo lugar. |
| Organización, aliado y sitio | Como dueño de un negocio que compara software POS, quiero ver la comparativa publicada con precios y fuentes, para decidir con datos verificables. |

**Avisos para comercios y soporte:**
- Balance y PyG cambian sus cifras: el balance es acumulado por clase PUC y el
  PyG separa las clases 6 y 7.
- Los proveedores con régimen `SIMPLIFICADO` ya no cuentan como exentos de
  retención (ese régimen ya no existe).
- Una nómina con retención aprobada antes del corte no se puede pagar hasta
  regularizar sus retenciones desde la tienda.
- Los roles personalizados necesitan los permisos de Nómina y Retenciones:
  ahora se exigen.

**Tag:** `release-2026-12-05` sobre el commit de merge `2a646195d` del PR #1662
en `main` (lo crea y publica quien despliega:
`git tag -a release-2026-12-05 2a646195d -m "Release 2026-12-05" && git push origin release-2026-12-05`).
