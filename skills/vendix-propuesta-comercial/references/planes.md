# Planes Vendix

Precios confirmados en la API pública el 2026-12-29 (antes, respaldo de la landing en producción: `apps/frontend/src/app/public/landing/vendix-landing/vendix-landing.component.ts`, `useCuratedFallbackPlans` y `COMPARISON_ROWS`). La fuente de verdad es la API pública `GET https://api.vendix.online/api/public/plans`; confírmalos con quien pide el documento antes de emitir.

La suscripción es un servicio en la nube con IVA del 0%.

| Plan (código) | Mensual | Trimestral | Anual |
|---|---|---|---|
| Vendix Impulsa (`vendix-impulsa`) | $49.900 | $142.200 | $538.900 |
| Emprendedor Pro (`emprendedor-pro`) | $69.900 | $199.000 | $749.000 |
| Empresarial Pro (`empresarial-pro`) | $89.900 | $259.000 | $969.000 |
| IA Business (`ia-business`) | $190.000 | $541.500 | $2.052.000 (10 % menos que pagar mes a mes) |

## Qué diferencia a cada plan

| | Impulsa | Emprendedor Pro | Empresarial Pro | IA Business |
|---|---|---|---|---|
| Usuarios | 1 | Ilimitados | Ilimitados | Ilimitados |
| Industrias | 1 | Ilimitadas y combinadas | Ilimitadas y combinadas | Ilimitadas y combinadas |
| Productos, POS, tienda en línea, inventario, compras, reportes | Ilimitados | Ilimitados | Ilimitados | Ilimitados |
| Comisión por venta | 0% | 0% | 0% | 0% |
| Facturación electrónica DIAN | No | No | Sí | Sí |
| Nómina electrónica y documento soporte | No | No | Sí | Sí |
| Contabilidad automatizada | No | No | Sí | Sí |
| Vexi IA | Límites de prueba | Extendidos | Extendidos | ×100 frente a Impulsa |
| IA Tools e IA Agents | No | No | No | Sí |

## Reglas para la propuesta

- Si el cliente necesita facturar electrónicamente, el plan mínimo es Empresarial Pro. Si eligen un plan sin facturación, dilo en las condiciones.
- Si el negocio combina varias industrias (hotel + restaurante, por ejemplo), Impulsa no sirve: solo admite una industria y un usuario.
- La facturación y los demás documentos electrónicos ante la DIAN son **opcionales** según la necesidad del negocio. Nunca los presentes como obligatorios para usar Vendix, ni afirmes si el cliente está o no obligado a facturar: eso lo define él con su contador.
- Solo si decide activarlos necesita la resolución de numeración y el certificado digital: incluido en los ciclos trimestral y anual; con el mensual cuesta $200.000 COP, IVA incluido.
- **Asistencia personalizada (toda propuesta lo dice):** un solo paquete gratuito de implementación inicial, 4 horas o 2 visitas, lo que se complete primero. Después, asistencia avanzada por paquetes de 4 horas a $160.000 COP ($40.000 por hora, IVA incluido), también en máximo 2 visitas, presencial o virtual y acordada antes.
