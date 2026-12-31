---
name: vendix-loyalty
description: >
  Tarjeta de fidelidad (QUI-1492): sellos calculados desde la venta, libro inmutable, premio como cupón personal, enlaces, Google Wallet, avisos, campañas e interruptores. Trigger: `domains/store/loyalty`, `ecommerce/loyalty`, `loyalty_*`, sellos, premio, encender o apagar fidelidad.
license: MIT
metadata:
  author: rzyfront
  version: "1.0"
  scope: [root]
  auto_invoke:
    - "Editing `apps/backend/src/domains/store/loyalty/*` or `domains/ecommerce/loyalty/*`"
    - "Changing any `loyalty_*` table, `platform_settings.loyalty` or `store_loyalty_settings`"
    - "Changing coupon, refund, cancel or payment code that touches `loyalty_reward_id`"
    - "Editing the loyalty panel in POS/table, `/fidelidad` pages or Marketing › Fidelidad"
    - "Turning the loyalty card on or off, or diagnosing a sale without stamps"
---

## Alcance

Reglas que no se pueden romper al tocar la tarjeta. El detalle de negocio está en `odd/tasks/fidelidad.md`; encender, apagar, emisores y revisión diaria, en [references/encendido.md](references/encendido.md).

## Código

| Qué | Dónde |
| --- | --- |
| Reglas puras de sellos | `apps/backend/src/domains/store/loyalty/rules/` |
| Único que escribe el libro | `loyalty/ledger/loyalty-ledger.service.ts` |
| Cuándo se mide una venta | `loyalty/evaluator/` (cola `loyalty-evaluate`, barridos) |
| Premio: apartar, usar, soltar | `loyalty/rewards/loyalty-reward-claim.util.ts` |
| Saldo a favor y su asiento | `loyalty/rewards/loyalty-credit.service.ts` |
| Tarjeta y enlaces | `loyalty/cards/`, `domains/ecommerce/loyalty/` |
| Google y emisores | `loyalty/passes/` |
| Interruptores | `loyalty/settings/` |
| Caja y mesa | `apps/frontend/.../store/loyalty-counter/` |
| Configurar y Resultados | `apps/frontend/.../store/marketing/loyalty/` |
| Súper administrador | `apps/frontend/.../super-admin/loyalty/` |

## Reglas

1. **Nunca sumes por evento.** Se lee la venta, se calcula cuántos sellos le tocan hoy y se escribe la diferencia. Repetir o cambiar el orden da lo mismo.
2. **El libro (`loyalty_ledger`) no se edita ni se borra.** Un disparador de la base lo impide. Se corrige con otro movimiento.
3. **Orden de bloqueos:** orden → tarjeta → premio → saldo. Dos tarjetas, de menor a mayor.
4. **El cobro no espera a la fidelidad ni falla por ella.** Solo deja un aviso en la cola; lo perdido lo recoge el barrido.
5. **El premio manda en `loyalty_rewards`**; el cupón (`loyalty_reward_id`) es solo la forma de descontarlo. Solo `claimLoyaltyRewardInTx` y `releaseLoyaltyRewardInTx` lo cambian.
6. **IVA e INC del premio = la regla de cupones** (`coupon-line-discount.util`, `order-discount-tax.util`). No escribas otra.
7. **Un premio que ya es de una orden abierta se cobra aunque la función esté apagada o venza.**
8. **Un enlace no prueba quién es.** `new`, `unconfirmed` y `confirmed` muestran cosas distintas; la respuesta nunca dice si el celular ya era cliente ni trae el nombre guardado.
9. **Los avisos comerciales por WhatsApp o correo exigen `opted_in` en esa tienda**; las campañas respetan `opted_out` (`unknown` sí recibe). Todos pasan por el horario y los topes. «Premio listo» es de servicio.
10. **Apagada no existe:** ni menú, ni textos, ni herramientas de Vex, ni rutas del puente genérico, ni línea en el tiquete. Toda superficie nueva pregunta primero si está ofrecida.
11. **Nada en el panel principal.** El módulo vive en Marketing › Fidelidad.
12. **Sin `LOYALTY_ENCRYPTION_KEY` no se guarda ni se lee nada protegido.** Nunca uses una clave de respaldo ni escribas el dato en claro.

## Al agregar algo

- **Forma nueva de cobrar, devolver o cancelar:** que emita los eventos que oye `loyalty-evaluate.listener.ts` y mueva el premio en la misma transacción. Agrega el caso a `loyalty-reward-use.postgres.integration.spec.ts`.
- **Superficie que muestra un premio en varias sedes:** usa `rewardInStore` y `program-stores.ts`; no mires solo `active`.
- **Otra billetera:** implementa `PassPlatform` y agrégala a `PASS_PLATFORMS`.
- **Editor de módulos nuevo:** pásale `loyaltyAvailable`.

## Pruebas

- Una ruta por invocación. Las `*.postgres.integration.spec.ts` corren en GitHub (`.github/ci-specs/backend-workflows-postgres.txt`).
- Dinero: `loyalty-reward-use.postgres.integration.spec.ts` cuadra venta, sellos, inventario y asientos.
- Pantalla: workflow «Fidelidad en pantalla» (`apps/frontend/e2e/loyalty/`), con datos inventados y base desechable. Deja capturas en celular y escritorio, claro y oscuro.

## Skills relacionados

`vendix-prisma-migrations`, `vendix-inventory-stock`, `vendix-auto-entries`, `vendix-tax-typing`, `vendix-ecommerce-checkout`, `vendix-restaurant-table-qr`, `vendix-permissions`, `vendix-panel-ui`.
