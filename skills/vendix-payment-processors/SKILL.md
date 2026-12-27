---
name: vendix-payment-processors
description: >
  Payment processor system: strategy registration, store credentials, webhooks, Wompi,
  and SaaS recurrent charges. Trigger: When adding payment processors, changing payment
  gateway logic, handling webhooks, or working with Wompi recurrent billing.
license: MIT
metadata:
  author: rzyfront
  version: "1.2"
  scope: [root]
  auto_invoke: "Adding new payment processors, modifying payment gateway logic, working with payment webhooks"
---

## When to Use

- Adding or modifying payment gateways such as cash, card, PayPal, bank transfer, Wompi, or wallet.
- Working with `store_payment_methods`, credential encryption, masking, or gateway config schemas.
- Handling store payment webhooks or Wompi transaction confirmation.
- Working on SaaS subscription charges through Wompi recurrent payment sources.

## Source of Truth

- Module registration: `apps/backend/src/domains/store/payments/payments.module.ts`
- Strategy router: `apps/backend/src/domains/store/payments/services/payment-gateway.service.ts`
- Interfaces: `apps/backend/src/domains/store/payments/interfaces/`
- Credential service: `apps/backend/src/domains/store/payments/services/payment-encryption.service.ts`
- Store payment method CRUD: `apps/backend/src/domains/store/payments/services/store-payment-methods.service.ts`
- Webhooks: `apps/backend/src/domains/store/payments/webhook.controller.ts` and `services/webhook-handler.service.ts`
- Wompi processor: `apps/backend/src/domains/store/payments/processors/wompi/wompi.processor.ts`
- SaaS Wompi charges: `apps/backend/src/domains/store/subscriptions/services/subscription-payment.service.ts`

## Architecture

`system_payment_methods` is the global catalog. `store_payment_methods` activates/configures methods per store. `PaymentsModule.onModuleInit()` registers processor instances in `PaymentGatewayService`, keyed by `system_payment_methods.type`.

Currently registered processor types (`onModuleInit`): `cash`, `cash_on_delivery`, `card` (Stripe), `paypal`, `bank_transfer`, `wompi`, `wallet`, `addi`.

`system_payment_methods.processing_mode` (`DIRECT` | `ONLINE` | `ON_DELIVERY`) drives which methods each channel shows (ecommerce filter: `vendix-ecommerce-checkout`).

The Prisma enum also includes `voucher`; verify registration/usage before assuming a processor exists.

## Processor Contract

Every processor extends `BasePaymentProcessor` and implements:

- `processPayment(data: PaymentData)`
- `refundPayment(...)`
- `validatePayment(...)`
- `getPaymentStatus(...)`
- `validateWebhook(...)`

Current `PaymentData` includes required `idempotencyKey`. `storePaymentMethodId` is optional because SaaS subscription billing can charge with platform credentials instead of a per-store payment method.

Current `PaymentResult` may include `gatewayReference` and `errorCode` in addition to success/status/transaction fields. Wompi recurrent revocation uses `errorCode: 'PAYMENT_SOURCE_REVOKED'`.

## Credentials

Store credentials live in `store_payment_methods.custom_config`.

- Sensitive fields are encrypted with AES-256-GCM by `PaymentEncryptionService` when `PAYMENT_ENCRYPTION_KEY` is configured.
- Encrypted format is `iv:authTag:ciphertext`.
- If the env key is missing, credentials are stored without encryption; do not rely on encryption in local/dev unless configured.
- API responses must return masked values (`****last4`), never raw decrypted config.
- Internal processing uses `StorePaymentMethodsService.getDecryptedConfig()`.

Sensitive field map currently includes:

- `wompi`: `private_key`, `events_secret`, `integrity_secret`
- `addi`: `client_secret`, `callback_password`
- `stripe`: `secret_key`, `webhook_secret`
- `paypal`: `client_secret`

## Store Webhooks

Webhook controller base path is `POST /store/webhooks` with routes for `stripe`, `paypal`, `bank-transfer`, and `wompi`.

Webhook handlers run without normal tenant context. Use `prisma.withoutScope()` for webhook lookup/update paths, and derive tenant/store from payload/reference where needed.

Wompi specifics:

- Store id is extracted from references shaped like `vendix_{storeId}_{orderId}_{timestamp}`.
- Signature validation loads the store's Wompi method in any state (enabled first) and decrypts config: a payment started before turning it off or disconnecting still has to be confirmed.
- After connecting another account, `custom_config.previous_keys` keeps the earlier keys while a payment or refund is on its way. To ask Wompi about an existing payment use `wompiLookup`/`wompiOwner` (`processors/wompi/wompi-accounts.ts`), never the current keys alone, and pass its `created_at`: a previous account is only asked for payments that could have started in it; new charges only use the current ones. A reference issued before the change is checked there first (`assertNotPaidInPreviousAccount`, in every channel that can retry it) and is not charged again while it is alive or cannot be checked.
- Another public key is another account: no saved secret is inherited. Wompi cannot confirm the events and integrity secrets, so never report them as verified.
- Wompi webhook endpoint must return HTTP 200 even on validation/processing failure to avoid unwanted provider retry behavior.
- Handler deduplicates through `webhook_event_dedup`.
- Lookup priority is `payments.gateway_reference`, then `payments.transaction_id`, then legacy transaction reference.
- Payment updates use compare-and-swap protections against terminal states.

## Addi (QUI-1406)

- Charges only in its own page: `AddiPaymentsService` (orders of the online store and payment pages). `AddiProcessor` only refunds; the counter always gets `PAY_ADDI_ONLINE_ONLY_001`.
- `POST /store/webhooks/addi` is the only thing that marks a payment as paid. It is checked with the Basic Auth credentials of the account the payment was asked to, and answers 401/5xx on failure so Addi repeats it.
- One request per order for its whole life (`payments.gateway_reference = addi_{store}_{order}_{hex}`); a payment page keeps its attempts in `payment_links` (`wompi_link_id` starts with `addi_`), so any query of the store's links must exclude them.
- Addi has no status query: a cron expires what nobody finished and releases the inventory.
- Addi takes ONE refund per purchase, whole or partial (`REFUND_ADDI_ONCE_001`).
- A late approval that Addi gave back ends as `cancelled` with `late_return`, never `refunded`: `refunded` counts as money received whose way out is in `refunds`.
- Its `system_payment_methods` row is born `is_active = false`: no store sees it until the platform turns it on.

## Wompi Recurrent Charges

Do not reuse a Wompi `transaction.id` as a recurring token. The recurrent/MIT path uses a Wompi `payment_source_id` and sends transactions with `recurrent: true` and no `payment_method` payload.

SaaS subscription charges do not go through `PaymentGatewayService`; `SubscriptionPaymentService` calls `WompiProcessor` directly with platform credentials from `PlatformGatewayService`.

Current behavior:

- Recurrent path uses `provider_payment_source_id`.
- Metadata includes `payment_source_id` and `wompiConfig`.
- Fresh acceptance/personal auth tokens may be fetched for the transaction request.
- `INVALID_PAYMENT_SOURCE` and not-found-like COF failures map to `PAYMENT_SOURCE_REVOKED`.
- Revoked sources are marked invalid, `consecutive_failures` resets to `0`, `replaced_at` is set, an event is emitted, and failover may be attempted.
- Legacy inline token path is controlled by `WOMPI_RECURRENT_ENFORCE`.
- Telemetry logs `WOMPI_CHARGE_PATH path=recurrent|legacy|no_pm|recurrent_failover`.

## Adding a Processor

1. Create a processor directory under `apps/backend/src/domains/store/payments/processors/{name}/`.
2. Implement `BasePaymentProcessor` and provider client/types as needed.
3. Register the module/provider in `payments.module.ts` and register the type in `onModuleInit()`.
4. Add or update `system_payment_methods` seed data and config schema.
5. Add Prisma enum/migration if introducing a new `payment_methods_type_enum` value; load `vendix-prisma-migrations` first.
6. Add credential validator and sensitive-key entries when the provider has secrets.
7. Add webhook route/handler only if the provider sends async events.
8. If the store connects its own account, add the gateway to `PAYMENT_GATEWAYS` (`connectors/payment-gateways.ts`): fields, environments, key check. Conectores › Pagos paints it from there; no screen changes (QUI-1405). There is one configuration per gateway, the `store_payment_methods` row; connecting never turns the method on.

## Pitfalls

- Do not process POS digital payments inside the same DB transaction that creates the order; commit the order first.
- Do not expose `custom_config` secrets in API responses.
- Do not use scoped Prisma inside webhooks without a context; use explicit unscoped queries.
- Do not assume Wompi recurrent `404` maps to a distinct not-found error; current code treats it as revoked.
- Do not claim Wompi acceptance tokens are cached with TTL unless current code confirms it.

## Related Skills

- `vendix-prisma-scopes` - Scoped and unscoped Prisma usage
- `vendix-prisma-migrations` - Safe enum/schema migrations
- `vendix-multi-tenant-context` - Store context resolution
- `vendix-ecommerce-checkout` - Ecommerce Wompi checkout flow
- `vendix-saas-billing` - SaaS subscription payment flows
