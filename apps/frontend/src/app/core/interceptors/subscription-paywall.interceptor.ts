import { HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { Injector, inject } from '@angular/core';
import { Router } from '@angular/router';
import { catchError, throwError } from 'rxjs';
import {
  PaywallDetails,
  SubscriptionAccessService,
} from '../services/subscription-access.service';
import { StoreAvailabilityService } from '../services/store-availability.service';
import {
  PlanModuleDenialDetails,
  PlanPaywallService,
} from '../services/plan-paywall.service';
import { isSaleFlow } from '../../shared/constants/plan-modules';
import { ToastService } from '../../shared/components/toast/toast.service';
import { AuthFacade } from '../store/auth/auth.facade';
import { canManageFiscal } from '../models/fiscal-status.model';
import { ERROR_MESSAGES } from '../utils/error-messages';

/**
 * F2-R15 · data blocks of the emission (plan OK, data missing). The backend
 * answers them with `details.pending: [{ key, label, action_route }]`.
 */
const FISCAL_DATA_CODES = new Set<string>([
  'INVOICING_AREA_001',
  'INVOICING_ENABLEMENT_001',
  'PAYROLL_PROVIDER_002',
]);

export const COMPLETE_SETUP_LABEL = 'Completar configuración';
export const ASK_ADMIN_LINE =
  'Pídele al administrador que complete la configuración fiscal.';

interface EmissionPendingItem {
  key: string;
  label: string;
  action_route: string;
}

function readPending(details: unknown): EmissionPendingItem[] {
  const raw = (details as { pending?: unknown } | null | undefined)?.pending;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is EmissionPendingItem =>
      !!item &&
      typeof item === 'object' &&
      typeof (item as EmissionPendingItem).action_route === 'string' &&
      (item as EmissionPendingItem).action_route.startsWith('/'),
  );
}

/**
 * Error codes that should trigger the paywall modal.
 *
 * Backend emits these via `VendixHttpException` with HTTP 402/403/409. The
 * codes map to subscription / plan / trial enforcement scenarios documented
 * in the `vendix-subscription-gate` and `vendix-error-handling` skills.
 *
 * NOTE: We intentionally filter by `error_code` (not by HTTP status) because
 * the backend gate emits the same business codes across multiple statuses
 * (402 for payment-required, 403 for access-denied, 409 for state conflicts).
 * Filtering by status excluded valid 409 cases and produced silent no-modal
 * regressions.
 */
const BLOCKING_CODES = new Set<string>([
  'SUBSCRIPTION_002',
  'SUBSCRIPTION_003',
  'SUBSCRIPTION_004',
  'SUBSCRIPTION_005',
  'SUBSCRIPTION_006',
  'SUBSCRIPTION_007',
  'SUBSCRIPTION_008',
  'SUBSCRIPTION_009',
  // SUBSCRIPTION_011 — the store's plan was retired from the catalog, so the
  // renewal could not run. It is a 402 and blocks exactly like 008/009 (the
  // backend `stateToMode()` keeps mode/severity identical and only swaps the
  // reason), so it must open the paywall with the same force. What changes is
  // the truth shown: this store owes nothing, and telling it "falta de pago"
  // generates support tickets and destroys trust. The truthful code wins.
  'SUBSCRIPTION_011',
  'PLAN_001',
  'TRIAL_001',
  // P7.1 — a Flows plan limit (402). Paywall with "Mejorar plan"; the screen
  // or action that failed shows no error of its own.
  'WORKFLOW_PLAN_LIMIT_REACHED',
]);

const DUNNING_ROUTE = '/admin/subscription/dunning';
const PICKER_ROUTE = '/admin/subscription/picker';
const PLANS_ROUTE = '/admin/subscription/plans';

/**
 * F7 — fallback que infiere la feature IA pedida desde la URL que falló
 * con `SUBSCRIPTION_005/006`, cuando el backend no la trae en `details`.
 * Solo cubre rutas de tienda conocidas; ante duda retorna `null` y el
 * modal muestra el copy genérico (nunca se inventa una feature).
 */
const AI_FEATURE_BY_URL: Array<{ match: RegExp; feature: string }> = [
  { match: /\/store\/ai-chat|\/store\/vexi|\/conversations/i, feature: 'streaming_chat' },
  { match: /\/store\/ai-agents|\/agent/i, feature: 'tool_agents' },
  // Sin entrada para embeddings/RAG: no se cobran ni se topan por tienda
  // (decisión del dueño, 2026-11-24), así que no hay paywall que inferir.
  { match: /\/ai-queue|\/ocr|\/(receipt|expense)-scan|\/toolbox/i, feature: 'async_queue' },
  { match: /\/voice|\/speech/i, feature: 'realtime_voice' },
  { match: /\/ai-engine\/.*generate|\/copy|\/descriptions/i, feature: 'text_generation' },
];

function inferAiFeature(url: string): string | null {
  for (const { match, feature } of AI_FEATURE_BY_URL) {
    if (match.test(url)) return feature;
  }
  return null;
}

/**
 * Functional HTTP interceptor that listens for subscription / plan enforcement
 * errors (any HTTP status with a known `error_code`) and opens the paywall
 * modal via `SubscriptionAccessService`. The error is always re-thrown so
 * callers can still handle/log it locally.
 *
 * Order: must run AFTER auth interceptor (so token refresh on 401 happens
 * first) — register it last in the `withInterceptors([...])` chain.
 */
export const subscriptionPaywallInterceptor: HttpInterceptorFn = (req, next) => {
  const access = inject(SubscriptionAccessService);
  const router = inject(Router);
  const storeAvailability = inject(StoreAvailabilityService);
  const planPaywall = inject(PlanPaywallService);
  // Resolved lazily: only the fiscal data branch needs them.
  const injector = inject(Injector);
  return next(req).pipe(
    catchError((err: unknown) => {
      if (err instanceof HttpErrorResponse) {
        const body = err.error as
          | {
              error_code?: string;
              message?: string;
              details?: PaywallDetails;
            }
          | null
          | undefined;
        const code = body?.error_code ?? '';

        // Public storefront: the backend hard-blocks checkout when the store
        // is unavailable. Instead of the subscription paywall, re-show the
        // branded "store unavailable" banner so the customer understands why
        // the action failed. Re-throw so the caller can still handle the error.
        if (code === 'ECOM_CHECKOUT_004') {
          try {
            storeAvailability.reopen();
          } catch {
            // Swallow — never block error propagation.
          }
          return throwError(() => err);
        }

        // Plan switch off (QUI-680b emission, QUI-1092 AI workflow nodes and
        // Vex in the design editors): no plan blocks a module, but using a feature
        // the plan turns off answers this code. Upgrade paywall (feature,
        // plans that include it, «Ver planes y mejorar»), once per feature
        // per session. Re-thrown like the rest.
        // Never during a sale (`isSaleFlow`: sale endpoint or a screen with a
        // sale in progress): a paywall must not cover a cart or a payment.
        // The backend already recorded the refusal in its access audit.
        if (code === 'PLAN_MODULE_NOT_INCLUDED') {
          if (isSaleFlow({ apiPath: req.url, method: req.method, uiRoute: router.url })) {
            console.warn(
              `[plan-gate] PLAN_MODULE_NOT_INCLUDED during a sale, paywall skipped: ${req.method} ${req.url.split('?')[0]}`,
            );
            return throwError(() => err);
          }
          if (!router.url.startsWith(PLANS_ROUTE)) {
            try {
              planPaywall.showFromApi(body?.details as unknown as PlanModuleDenialDetails);
            } catch {
              // Swallow — never block error propagation.
            }
          }
          return throwError(() => err);
        }

        // F2-R15 (R4): the plan allows the emission but data is missing. One
        // guided toast: who manages the fiscal setup gets «Completar
        // configuración» to the first pending screen; anyone else is told to
        // ask the administrator. The screen's own error toast with the same
        // message is dropped by `ToastService.guidedWarning`.
        const pending = FISCAL_DATA_CODES.has(code)
          ? readPending(body?.details)
          : [];
        const pendingMessage =
          body?.message?.trim() || ERROR_MESSAGES[code] || '';
        if (pending.length > 0 && pendingMessage) {
          try {
            const message = pendingMessage;
            const toast = injector.get(ToastService);
            if (canManageFiscal(injector.get(AuthFacade))) {
              toast.guidedWarning(message, {
                action: {
                  label: COMPLETE_SETUP_LABEL,
                  onClick: () => void router.navigateByUrl(pending[0].action_route),
                },
              });
            } else {
              toast.guidedWarning(message, { suffix: ASK_ADMIN_LINE });
            }
          } catch {
            // Swallow — never block error propagation.
          }
          return throwError(() => err);
        }

        const blocking = BLOCKING_CODES.has(code);
        if (blocking) {
          // Always open the paywall modal first — informative UX comes
          // before any redirect. The modal contains the CTA that takes the
          // user to the picker / dunning / plans page, so we let the modal
          // drive navigation instead of redirecting silently. Skip the
          // modal only when the user is already on the destination page
          // (avoids stacking duplicate modals on top of the dunning board
          // or the picker, which already display their own state UI).
          const onPickerPath = router.url.startsWith(PICKER_ROUTE);
          const onDunningPath = router.url === DUNNING_ROUTE;
          const onPlansPath = router.url.startsWith(PLANS_ROUTE);
          const onSubscriptionTree = router.url.startsWith('/admin/subscription');
          // We still suppress the modal if the user is already deep in the
          // subscription tree on the matching destination page — the page
          // itself will surface the modal via its own effect.
          const suppressModal =
            (code === 'SUBSCRIPTION_004' &&
              body?.details?.subscription_state === 'no_plan' &&
              onPickerPath) ||
            ((code === 'SUBSCRIPTION_008' || code === 'SUBSCRIPTION_009') &&
              onDunningPath) ||
            // SUBSCRIPTION_011 recovers on the plan catalog (there is no debt
            // to settle on the dunning board), so its "already on the
            // destination" page is the catalog / picker, not dunning.
            (code === 'SUBSCRIPTION_011' && (onPlansPath || onPickerPath)) ||
            // The /admin/subscription page (my-subscription) opens its own
            // paywall modal via effect — let that flow win.
            (router.url === '/admin/subscription' && onSubscriptionTree);
          if (!suppressModal) {
            // F7 — en 005/006 el modal muestra plan actual + siguiente plan
            // para la funcionalidad pedida. La feature viene en `details`
            // cuando el backend la envía; si no, se infiere de la URL como
            // fallback (solo rutas IA conocidas). Sin feature el modal usa
            // el copy genérico — nunca se bloquea ni se inventa el dato.
            let details = body?.details;
            let requestedFeature: string | null = null;
            if (code === 'SUBSCRIPTION_005' || code === 'SUBSCRIPTION_006') {
              requestedFeature =
                details?.feature?.toString().trim() ||
                inferAiFeature(req.url) ||
                null;
              if (requestedFeature && details?.feature !== requestedFeature) {
                details = { ...(details ?? {}), feature: requestedFeature };
              }
            }
            try {
              access.openPaywall(code, body?.message, details);
            } catch {
              // Swallow modal open errors so the original HTTP error still
              // propagates to the caller.
            }
            if (requestedFeature) {
              try {
                access.loadUpgradeSuggestion(requestedFeature);
              } catch {
                // Suggestion is best-effort; the base modal is already open.
              }
            }
          }
        }
      }
      return throwError(() => err);
    }),
  );
};
