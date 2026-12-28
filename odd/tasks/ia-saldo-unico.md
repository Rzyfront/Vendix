# Un solo saldo de IA (QUI-1477)

## Specs

Como dueño de una tienda, quiero un solo saldo de IA, para entender cuánto me queda sin sumar contadores distintos.

- Chat y lectura de documentos gastan sus tokens reales, como antes.
- Equivalencias iniciales: una imagen 350.000 tokens; un minuto de voz 320.000; un minuto de dictado 6.400; una clasificación 1.600. Búsquedas y voz del dispositivo no gastan.
- El administrador de Vendix cambia las equivalencias en Suscripciones → Equivalencias de IA (`platform_settings`, llave `ai_pool_rates`). Un cambio solo aplica a lo que se gaste después.
- Antes de crear una imagen se dice cuánto gasta, en mensajes aproximados, y se revisa que haya saldo.
- Lo que falla o no se entrega no se descuenta. Cada uso se descuenta una vez.
- Los topes de trabajos (`async_queue`) y de segundos de voz (`realtime_voice`) ya no frenan ni se muestran como tope.
- Un plan con IA en cero sigue sin IA. Las recargas pagan cualquier uso.

Archivos clave: `types/ai-pool-rates.ts`, `types/ai-pool-detail.ts`, `services/ai-pool.service.ts` (en `apps/backend/src/domains/store/subscriptions`), `ai-engine.service.ts`, `shared/components/ai-image-cost`.

## Tasks

- [x] Equivalencias, cobro único y revisión previa del saldo
- [x] Detalle del gasto del mes (`GET store/subscriptions/usage/ai-detail`)
- [x] Pantalla de equivalencias y textos de planes, ayuda y avisos
- [ ] Confirmar el minuto de voz con audios reales

## Log

- 28-dic: sin migraciones. Lo gastado antes de publicar no se vuelve a cobrar; en el detalle se reparte por tipo según los registros de uso.
- 28-dic, corrección 1: antes de activar la voz se dice cuánto gasta y cuánto queda del saldo único. El audio de un flujo se guarda y después se cobra, una vez por paso. Una imagen que no cabe en el plan se reparte con la recarga. La frase que llega después de interrumpir no se cobra. Las equivalencias se leen en `GET store/subscriptions/usage/ai-rates`.
