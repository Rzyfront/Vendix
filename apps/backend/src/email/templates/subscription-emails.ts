/**
 * Subscription-related email templates (G10 — Vendix SaaS consolidation).
 *
 * All copy is in Spanish (es-CO). No i18n keys: copy is inline by design.
 *
 * IMPORTANT — No-refund disclaimer:
 *   Vendix subscriptions are NOT refundable. The disclaimer MUST appear in
 *   the cancellation and payment-confirmed templates. Removing it requires
 *   product/legal sign-off.
 *
 * Templates return `{ subject, html, text }`. The HTML is intentionally
 * minimal (compatible with most email clients, no external assets). The
 * text version is rendered for clients that block HTML.
 */

const COMPANY_NAME = 'Vendix';
const SUPPORT_EMAIL = 'soporte@vendix.com';

const NO_REFUND_NOTICE_TEXT =
  'Recuerda: las suscripciones de Vendix no son reembolsables. ' +
  'Cancelar detiene la próxima renovación, pero el periodo en curso ' +
  'ya facturado no genera devolución.';

const NO_REFUND_NOTICE_HTML = `
  <div style="background-color:#FEF3C7;border-left:4px solid #F59E0B;padding:16px 20px;margin:24px 0;border-radius:8px;color:#78350F;font-size:14px;line-height:1.6;">
    <strong>Importante:</strong> ${NO_REFUND_NOTICE_TEXT}
  </div>
`;

/**
 * Vendix-branded e-mail layout. `title` is inserted as-is: pass fixed copy or
 * escaped text, never raw user input. Also used by the reminder due e-mail.
 */
export function wrapHtml(title: string, bodyHtml: string): string {
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;margin:0;padding:0;background-color:#F8FAFC;color:#1F2937;">
  <div style="max-width:600px;margin:24px auto;background-color:#FFFFFF;border-radius:12px;overflow:hidden;box-shadow:0 4px 6px rgba(0,0,0,0.08);">
    <div style="background:linear-gradient(135deg,#7ED7A5 0%,#2F6F4E 100%);padding:32px 24px;text-align:center;">
      <h1 style="color:#FFFFFF;margin:0;font-size:24px;font-weight:700;">${title}</h1>
    </div>
    <div style="padding:32px 28px;line-height:1.6;font-size:15px;color:#1F2937;">
      ${bodyHtml}
      <hr style="border:none;border-top:1px solid #E5E7EB;margin:32px 0 20px;">
      <div style="color:#6B7280;font-size:13px;">
        ¿Necesitas ayuda? Escríbenos a
        <a href="mailto:${SUPPORT_EMAIL}" style="color:#2F6F4E;">${SUPPORT_EMAIL}</a>.
      </div>
    </div>
    <div style="background-color:#1F2937;padding:20px 24px;text-align:center;color:#9CA3AF;font-size:12px;">
      © ${new Date().getFullYear()} ${COMPANY_NAME}. Todos los derechos reservados.
    </div>
  </div>
</body>
</html>`;
}

export interface WelcomeData {
  storeName: string;
  organizationName?: string;
  planName: string;
  panelUrl?: string;
}

export interface CancellationData {
  storeName: string;
  organizationName?: string;
  planName: string;
  endsAt?: string; // formatted date
  reactivateUrl?: string;
  includeNoRefundNotice?: boolean;
}

export interface ReactivationData {
  storeName: string;
  organizationName?: string;
  planName: string;
  nextRenewalDate?: string;
}

export interface TrialEndingData {
  storeName: string;
  organizationName?: string;
  planName: string;
  bucket: 'today' | '1d' | '3d';
  upgradeUrl?: string;
  trialEndsAt?: string; // formatted date
}

export interface ApiPlanExpiryData {
  kind: '7d' | '3d' | '1d' | 'cutoff';
  storeName: string;
  storeTaxId?: string; // NIT (con dígito de verificación si existe)
  organizationName?: string;
  cutoffAt: string; // fecha y hora del corte, ya formateadas (Colombia)
  renewUrl?: string;
}

export interface PlanIntentReminderData {
  firstName?: string;
  planName: string;
  billingCycle?: string | null;
  expiresAt?: string; // formatted date
  ctaUrl: string;
}

const CYCLE_LABELS: Record<string, string> = {
  monthly: 'mensual',
  quarterly: 'trimestral',
  semiannual: 'semestral',
  annual: 'anual',
  lifetime: 'de por vida',
};

export interface PaymentConfirmedData {
  invoiceNumber: string;
  amount: string;
  currency: string;
  planName: string;
  periodStart: string;
  periodEnd: string;
  storeName?: string;
  organizationName?: string;
  paymentMethod?: string;
}

export interface DunningData {
  storeName: string;
  planName: string;
  amountDue?: string;
  currency?: string;
  retryUrl?: string;
  daysOverdue?: number;
}

export interface SuspendedData {
  storeName: string;
  planName: string;
  reactivateUrl?: string;
}

export interface PaymentMethodExpiringData {
  storeName: string;
  cardLast4?: string;
  expiresOn?: string;
  updateUrl?: string;
}

export interface PaymentMethodExpiredData {
  storeName: string;
  cardLast4?: string;
  cardBrand?: string;
  expiredOn?: string; // formatted date string ("dd/MM/yyyy")
  updateUrl?: string;
}

export interface PaymentMethodInvalidatedDueToFailuresData {
  storeName: string;
  cardLast4?: string;
  cardBrand?: string;
  consecutiveFailures: number;
  updateUrl?: string;
}

export interface NextRenewalData {
  storeName: string;
  organizationName?: string;
  planName: string;
  renewsAt?: string; // formatted date
  amount?: string;
  currency?: string;
  manageUrl?: string;
}

export interface RetentionOfferData {
  storeName: string;
  planName: string;
  offerDescription?: string;
  acceptUrl?: string;
}

/**
 * Auto-renew disabled because the originating charge arrived WITHOUT a
 * tokenizable payment method (no recurring credential). The store must add a
 * card to restart autopay. Mirrors `paymentMethodExpired` layout.
 */
export interface AutoRenewDisabledNoCredentialData {
  storeName: string;
  planName: string;
  organizationName?: string;
  paymentUrl?: string;
}

/**
 * Auto-renewal charge failed (retry budget exhausted by the renewal cron).
 * Mirrors `paymentMethodExpired` / `dunningSoft` layout — Spanish copy, CTA
 * to the subscription/payment screen.
 */
export interface AutoRenewChargeFailedData {
  storeName: string;
  planName: string;
  organizationName?: string;
  paymentUrl?: string;
}

/**
 * `subscription.billing.auto-renew-rearmed.email` payload — el autopago volvió a
 * quedar armado porque el comerciante guardó una tarjeta cobrable.
 */
export interface AutoRenewRearmedData {
  storeName: string;
  planName: string;
  organizationName?: string;
  paymentUrl?: string;
  /** Etiqueta legible de la tarjeta, ej. `VISA ****4242`. */
  cardLabel?: string | null;
  /** Fecha del próximo cobro, ya formateada para el lector. */
  nextChargeAt?: string | null;
}

/**
 * `subscription.archived-plan-ending.email` payload.
 *
 * Bucket-aware exactly like {@link TrialEndingData}: the notifier walks the
 * same 3d/1d/today ladder. `planName` is the RETIRED plan (the one no longer
 * offered), not the plan the store should move to.
 */
export interface ArchivedPlanEndingData {
  storeName: string;
  organizationName?: string;
  planName: string;
  bucket: 'today' | '1d' | '3d';
  periodEndsAt?: string; // formatted date
  choosePlanUrl?: string;
}

export const SubscriptionEmailTemplates = {
  /** subscription.welcome.email */
  welcome(data: WelcomeData) {
    const subject = `¡Bienvenido a ${COMPANY_NAME}! Tu plan ${data.planName} está activo`;
    const panelLink = data.panelUrl
      ? `<p style="margin:24px 0;text-align:center;">
           <a href="${data.panelUrl}" style="display:inline-block;background:#2F6F4E;color:#FFFFFF;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;">Ir al panel</a>
         </p>`
      : '';
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;">¡Hola${data.organizationName ? ' ' + data.organizationName : ''}!</p>
      <p>Tu suscripción al plan <strong>${data.planName}</strong> para la tienda <strong>${data.storeName}</strong> ya está activa.</p>
      <p>Estas son algunas funcionalidades clave que ya tienes disponibles:</p>
      <ul style="padding-left:20px;color:#374151;">
        <li>Gestión completa de inventario y pedidos.</li>
        <li>Reportes financieros y contables.</li>
        <li>Asistente de IA integrado.</li>
        <li>Multi-tienda y multi-canal.</li>
      </ul>
      ${panelLink}
      <p>Cualquier duda, estamos para ayudarte.</p>
    `;
    const text =
      `¡Bienvenido a ${COMPANY_NAME}!\n\n` +
      `Tu plan ${data.planName} para la tienda ${data.storeName} ya está activo.\n\n` +
      `Funcionalidades clave: gestión de inventario, reportes, asistente IA, multi-tienda.\n\n` +
      (data.panelUrl ? `Acceso al panel: ${data.panelUrl}\n\n` : '') +
      `Soporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml('¡Bienvenido a Vendix!', body), text };
  },

  /** subscription.cancellation.email */
  cancellation(data: CancellationData) {
    const subject = `Cancelación de tu suscripción ${COMPANY_NAME}`;
    const reactivateBtn = data.reactivateUrl
      ? `<p style="margin:24px 0;text-align:center;">
           <a href="${data.reactivateUrl}" style="display:inline-block;background:#2F6F4E;color:#FFFFFF;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;">Reactivar suscripción</a>
         </p>`
      : '';
    const noRefundHtml = data.includeNoRefundNotice
      ? NO_REFUND_NOTICE_HTML
      : '';
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;">Confirmamos la cancelación de tu suscripción.</p>
      <p>Hemos procesado la cancelación del plan <strong>${data.planName}</strong> para la tienda <strong>${data.storeName}</strong>.</p>
      ${data.endsAt ? `<p>Tu acceso continuará hasta <strong>${data.endsAt}</strong>. Después de esa fecha la tienda quedará suspendida.</p>` : ''}
      ${noRefundHtml}
      <p>Si cambiaste de opinión, puedes reactivar tu suscripción en cualquier momento.</p>
      ${reactivateBtn}
    `;
    const noRefundText = data.includeNoRefundNotice
      ? `\n\n${NO_REFUND_NOTICE_TEXT}\n`
      : '';
    const text =
      `Cancelación de tu suscripción ${COMPANY_NAME}\n\n` +
      `Plan: ${data.planName} — Tienda: ${data.storeName}\n` +
      (data.endsAt ? `Acceso hasta: ${data.endsAt}\n` : '') +
      noRefundText +
      (data.reactivateUrl ? `\nReactivar: ${data.reactivateUrl}\n` : '') +
      `\nSoporte: ${SUPPORT_EMAIL}`;
    return {
      subject,
      html: wrapHtml('Cancelación de suscripción', body),
      text,
    };
  },

  /** subscription.reactivation.email */
  reactivation(data: ReactivationData) {
    const subject = `Bienvenido de vuelta a ${COMPANY_NAME}`;
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;">¡Qué bueno tenerte de vuelta!</p>
      <p>Tu suscripción al plan <strong>${data.planName}</strong> para la tienda <strong>${data.storeName}</strong> está reactivada.</p>
      ${data.nextRenewalDate ? `<p>Próxima renovación: <strong>${data.nextRenewalDate}</strong>.</p>` : ''}
      <p>Ya tienes acceso completo a todas las funcionalidades de tu plan.</p>
    `;
    const text =
      `Bienvenido de vuelta a ${COMPANY_NAME}\n\n` +
      `Plan: ${data.planName} — Tienda: ${data.storeName}\n` +
      (data.nextRenewalDate
        ? `Próxima renovación: ${data.nextRenewalDate}\n`
        : '') +
      `\nSoporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml('Bienvenido de vuelta', body), text };
  },

  /** payment.confirmed.email — wraps the canonical EmailTemplates.getPaymentConfirmedTemplate but adds the no-refund disclaimer mandated by G10. */
  paymentConfirmed(data: PaymentConfirmedData) {
    const subject = `Pago confirmado — Factura ${data.invoiceNumber}`;
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;">¡Gracias por tu pago!</p>
      <p>Hemos recibido y confirmado el pago de tu suscripción ${COMPANY_NAME}. Detalles:</p>
      <table style="width:100%;border-collapse:collapse;margin:20px 0;background:#F8FAFC;border-radius:8px;overflow:hidden;">
        <tr><td style="padding:10px 14px;color:#6B7280;font-size:14px;">Factura</td><td style="padding:10px 14px;text-align:right;font-weight:600;">${data.invoiceNumber}</td></tr>
        ${data.storeName ? `<tr><td style="padding:10px 14px;color:#6B7280;font-size:14px;border-top:1px solid #E5E7EB;">Tienda</td><td style="padding:10px 14px;text-align:right;font-weight:600;border-top:1px solid #E5E7EB;">${data.storeName}</td></tr>` : ''}
        <tr><td style="padding:10px 14px;color:#6B7280;font-size:14px;border-top:1px solid #E5E7EB;">Plan</td><td style="padding:10px 14px;text-align:right;font-weight:600;border-top:1px solid #E5E7EB;">${data.planName}</td></tr>
        <tr><td style="padding:10px 14px;color:#6B7280;font-size:14px;border-top:1px solid #E5E7EB;">Período</td><td style="padding:10px 14px;text-align:right;font-weight:600;border-top:1px solid #E5E7EB;">${data.periodStart} – ${data.periodEnd}</td></tr>
        ${data.paymentMethod ? `<tr><td style="padding:10px 14px;color:#6B7280;font-size:14px;border-top:1px solid #E5E7EB;">Método de pago</td><td style="padding:10px 14px;text-align:right;font-weight:600;border-top:1px solid #E5E7EB;">${data.paymentMethod}</td></tr>` : ''}
        <tr><td style="padding:14px;color:#166534;font-size:15px;font-weight:700;border-top:2px solid #E5E7EB;">Total pagado</td><td style="padding:14px;text-align:right;color:#166534;font-weight:700;border-top:2px solid #E5E7EB;">${data.amount} ${data.currency}</td></tr>
      </table>
      ${NO_REFUND_NOTICE_HTML}
    `;
    const text =
      `Pago confirmado — Factura ${data.invoiceNumber}\n\n` +
      `Plan: ${data.planName}\n` +
      (data.storeName ? `Tienda: ${data.storeName}\n` : '') +
      `Periodo: ${data.periodStart} – ${data.periodEnd}\n` +
      `Total: ${data.amount} ${data.currency}\n` +
      (data.paymentMethod ? `Método de pago: ${data.paymentMethod}\n` : '') +
      `\n${NO_REFUND_NOTICE_TEXT}\n\n` +
      `Soporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml('Pago confirmado', body), text };
  },

  /**
   * plan.intent.reminder.email — the visitor chose a plan, never completed the
   * purchase and the choice is about to be forgotten (7-day TTL). Gentle tone:
   * reminds the choice, says until when it is kept and that the free trial
   * keeps working meanwhile.
   */
  planIntentReminder(data: PlanIntentReminderData) {
    const cycle = data.billingCycle
      ? (CYCLE_LABELS[data.billingCycle] ?? data.billingCycle)
      : null;
    const planLabel = cycle ? `${data.planName} (${cycle})` : data.planName;
    const subject = `Tu plan ${data.planName} sigue esperándote`;
    const title = 'Tu plan sigue esperándote';
    const keepUntil = data.expiresAt
      ? `Guardamos tu elección hasta el <strong>${data.expiresAt}</strong>.`
      : 'Guardamos tu elección unos días más.';
    const keepUntilText = data.expiresAt
      ? `Guardamos tu elección hasta el ${data.expiresAt}.`
      : 'Guardamos tu elección unos días más.';
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;">Hola${data.firstName ? ' ' + data.firstName : ''},</p>
      <p>Hace unos días elegiste el plan <strong>${planLabel}</strong> en ${COMPANY_NAME}, pero no alcanzaste a completarlo.</p>
      <p>${keepUntil} Después de esa fecha tendrás que elegirlo de nuevo.</p>
      <p style="margin:24px 0;text-align:center;">
        <a href="${data.ctaUrl}" style="display:inline-block;background:#2F6F4E;color:#FFFFFF;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;font-size:16px;">Completar mi plan</a>
      </p>
      <p style="color:#6B7280;font-size:13px;">Mientras tanto puedes seguir usando tu prueba gratis sin ningún compromiso.</p>
    `;
    const text =
      `${subject}\n\n` +
      `Hola${data.firstName ? ' ' + data.firstName : ''},\n\n` +
      `Hace unos días elegiste el plan ${planLabel} en ${COMPANY_NAME}, pero no alcanzaste a completarlo.\n` +
      `${keepUntilText} Después de esa fecha tendrás que elegirlo de nuevo.\n\n` +
      `Completar mi plan: ${data.ctaUrl}\n\n` +
      `Mientras tanto puedes seguir usando tu prueba gratis sin ningún compromiso.\n` +
      `\nSoporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml(title, body), text };
  },

  /** trial.ending.email — bucket-aware: 3d/1d/today */
  trialEnding(data: TrialEndingData) {
    let subject: string;
    let urgencyMessage: string;
    let title: string;
    switch (data.bucket) {
      case 'today':
        subject = '⚠️ Tu prueba termina hoy';
        title = 'Tu prueba termina hoy';
        urgencyMessage = `<p style="background:#FEE2E2;border-left:4px solid #EF4444;padding:14px 18px;margin:20px 0;border-radius:8px;color:#7F1D1D;">
          <strong>Última oportunidad:</strong> tu período de prueba termina hoy.
          Activa un plan ahora para no perder acceso a tu tienda.
        </p>`;
        break;
      case '1d':
        subject = 'Tu prueba termina mañana';
        title = 'Tu prueba termina mañana';
        urgencyMessage = `<p style="background:#FEF3C7;border-left:4px solid #F59E0B;padding:14px 18px;margin:20px 0;border-radius:8px;color:#78350F;">
          Tu período de prueba termina en menos de 24 horas. Elige un plan
          para mantener el acceso.
        </p>`;
        break;
      case '3d':
      default:
        subject = 'Tu prueba termina en 3 días';
        title = 'Tu prueba termina en 3 días';
        urgencyMessage = `<p>Tu período de prueba en <strong>${COMPANY_NAME}</strong> termina pronto.
          Elige el plan que mejor se ajuste a tu negocio.</p>`;
    }
    const upgradeBtn = data.upgradeUrl
      ? `<p style="margin:24px 0;text-align:center;">
           <a href="${data.upgradeUrl}" style="display:inline-block;background:#2F6F4E;color:#FFFFFF;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;font-size:16px;">Elegir un plan</a>
         </p>`
      : '';
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;">Hola${data.organizationName ? ' ' + data.organizationName : ''},</p>
      ${urgencyMessage}
      <p>Tienda: <strong>${data.storeName}</strong></p>
      ${data.trialEndsAt ? `<p>Fecha de fin: <strong>${data.trialEndsAt}</strong></p>` : ''}
      ${upgradeBtn}
      <p style="color:#6B7280;font-size:13px;">Si no eliges un plan, tu tienda quedará suspendida y no podrá seguir operando hasta que actives una suscripción.</p>
      ${NO_REFUND_NOTICE_HTML}
    `;
    const text =
      `${subject}\n\n` +
      `Tienda: ${data.storeName}\n` +
      (data.trialEndsAt ? `Fecha de fin: ${data.trialEndsAt}\n` : '') +
      (data.upgradeUrl ? `\nElegir un plan: ${data.upgradeUrl}\n` : '') +
      `\n${NO_REFUND_NOTICE_TEXT}\n` +
      `\nSoporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml(title, body), text };
  },

  /**
   * subscription.api-plan-expiry.email — aviso al ALIADO antes de que venza la
   * suscripción de un comercio con plan API (S21, K5, K6). Sin días de gracia:
   * el comercio deja de emitir el mismo día y a la misma hora del corte. Sin
   * emojis. Los nombres se escapan porque llegan de datos del usuario.
   */
  apiPlanExpiry(data: ApiPlanExpiryData) {
    const esc = (v: string) =>
      v
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const store = esc(data.storeName);
    const nit = data.storeTaxId ? esc(data.storeTaxId) : undefined;
    const cutoff = esc(data.cutoffAt);
    const isCutoff = data.kind === 'cutoff';

    let subject: string;
    let title: string;
    let lead: string;
    switch (data.kind) {
      case '7d':
        subject = `Faltan 7 días para que venza la suscripción de ${data.storeName}`;
        title = 'Faltan 7 días para el corte';
        break;
      case '3d':
        subject = `Faltan 3 días para que venza la suscripción de ${data.storeName}`;
        title = 'Faltan 3 días para el corte';
        break;
      case '1d':
        subject = `Falta 1 día para que venza la suscripción de ${data.storeName}`;
        title = 'Falta 1 día para el corte';
        break;
      case 'cutoff':
      default:
        subject = `La emisión de ${data.storeName} se detuvo hoy`;
        title = `La emisión de ${store} se detuvo hoy`;
    }
    if (isCutoff) {
      lead = `<p style="background:#FEE2E2;border-left:4px solid #EF4444;padding:14px 18px;margin:20px 0;border-radius:8px;color:#7F1D1D;">
          <strong>La emisión de ${store} se detuvo hoy.</strong> La suscripción
          venció y el comercio ya no puede emitir. Renuévala para reanudar la
          emisión.
        </p>`;
    } else {
      lead = `<p style="background:#FEF3C7;border-left:4px solid #F59E0B;padding:14px 18px;margin:20px 0;border-radius:8px;color:#78350F;">
          La suscripción de <strong>${store}</strong> está por vencer. Si no la
          renuevas, el comercio deja de emitir ese mismo día y a esa misma hora:
          no hay días de gracia.
        </p>`;
    }
    const renewBtn = data.renewUrl
      ? `<p style="margin:24px 0;text-align:center;">
           <a href="${data.renewUrl}" style="display:inline-block;background:#2F6F4E;color:#FFFFFF;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;font-size:16px;">Renovar la suscripción</a>
         </p>`
      : '';
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;">Hola${data.organizationName ? ' ' + esc(data.organizationName) : ''},</p>
      ${lead}
      <p>Comercio: <strong>${store}</strong></p>
      ${nit ? `<p>NIT: <strong>${nit}</strong></p>` : ''}
      <p>${isCutoff ? 'Corte' : 'Fecha y hora del corte'}: <strong>${cutoff}</strong> (hora de Colombia)</p>
      ${renewBtn}
      <p style="color:#6B7280;font-size:13px;">${
        isCutoff
          ? 'Mientras la suscripción no se renueve, este comercio no puede emitir.'
          : 'Sin renovar, el comercio deja de emitir ese mismo día y a esa misma hora.'
      }</p>
    `;
    const text =
      `${subject}\n\n` +
      `Comercio: ${data.storeName}\n` +
      (data.storeTaxId ? `NIT: ${data.storeTaxId}\n` : '') +
      `${isCutoff ? 'Corte' : 'Fecha y hora del corte'}: ${data.cutoffAt} (hora de Colombia)\n\n` +
      (isCutoff
        ? `La emisión de ${data.storeName} se detuvo hoy. Renueva la suscripción para reanudarla.\n`
        : `Sin renovar, el comercio deja de emitir ese mismo día y a esa misma hora (sin días de gracia).\n`) +
      (data.renewUrl ? `\nRenovar la suscripción: ${data.renewUrl}\n` : '') +
      `\nSoporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml(title, body), text };
  },

  // -------------------------------------------------------------------------
  // STUBS for future gaps (G6/G11). Subjects + minimal body. No-refund notice
  // included where customer might confuse with refund. Mark with TODO when
  // there is no caller yet.
  // -------------------------------------------------------------------------

  /** dunning.soft.email — TODO: enqueue origin pendiente (G6 dunning) */
  dunningSoft(data: DunningData) {
    const subject = `Recordatorio de pago — ${COMPANY_NAME}`;
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;">No pudimos procesar tu pago</p>
      <p>El pago de tu suscripción al plan <strong>${data.planName}</strong> (tienda <strong>${data.storeName}</strong>) no fue procesado.</p>
      ${data.amountDue ? `<p>Monto pendiente: <strong>${data.amountDue} ${data.currency || ''}</strong>.</p>` : ''}
      <p>Reintentaremos automáticamente en las próximas horas. Si quieres adelantar el reintento, ingresa al panel.</p>
      ${data.retryUrl ? `<p style="text-align:center;margin:24px 0;"><a href="${data.retryUrl}" style="display:inline-block;background:#2F6F4E;color:#FFFFFF;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;">Reintentar pago</a></p>` : ''}
    `;
    const text = `${subject}\n\nPlan: ${data.planName} — Tienda: ${data.storeName}\n${data.amountDue ? `Monto pendiente: ${data.amountDue} ${data.currency || ''}\n` : ''}${data.retryUrl ? `Reintentar: ${data.retryUrl}\n` : ''}\nSoporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml('Recordatorio de pago', body), text };
  },

  /** dunning.hard.email — TODO: enqueue origin pendiente (G6 dunning) */
  dunningHard(data: DunningData) {
    const subject = `Acción requerida: pago vencido — ${COMPANY_NAME}`;
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;color:#B91C1C;">Tu suscripción está en riesgo de suspensión</p>
      <p>El pago de tu plan <strong>${data.planName}</strong> (tienda <strong>${data.storeName}</strong>) sigue pendiente${data.daysOverdue ? ` desde hace <strong>${data.daysOverdue} días</strong>` : ''}.</p>
      ${data.amountDue ? `<p>Monto pendiente: <strong>${data.amountDue} ${data.currency || ''}</strong>.</p>` : ''}
      <p>Si no recibimos el pago pronto, tu tienda será suspendida y dejará de operar.</p>
      ${data.retryUrl ? `<p style="text-align:center;margin:24px 0;"><a href="${data.retryUrl}" style="display:inline-block;background:#B91C1C;color:#FFFFFF;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;">Pagar ahora</a></p>` : ''}
    `;
    const text = `${subject}\n\nPlan: ${data.planName} — Tienda: ${data.storeName}\n${data.amountDue ? `Monto pendiente: ${data.amountDue} ${data.currency || ''}\n` : ''}${data.retryUrl ? `Pagar ahora: ${data.retryUrl}\n` : ''}\nSoporte: ${SUPPORT_EMAIL}`;
    return {
      subject,
      html: wrapHtml('Acción requerida: pago vencido', body),
      text,
    };
  },

  /** subscription.suspended.email — TODO: enqueue origin pendiente (G6) */
  suspended(data: SuspendedData) {
    const subject = `Tu tienda ha sido suspendida — ${COMPANY_NAME}`;
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;color:#B91C1C;">Tu tienda fue suspendida</p>
      <p>La tienda <strong>${data.storeName}</strong> (plan <strong>${data.planName}</strong>) ha sido suspendida por falta de pago.</p>
      <p>Para reactivarla, completa el pago pendiente desde tu panel.</p>
      ${data.reactivateUrl ? `<p style="text-align:center;margin:24px 0;"><a href="${data.reactivateUrl}" style="display:inline-block;background:#2F6F4E;color:#FFFFFF;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;">Reactivar tienda</a></p>` : ''}
    `;
    const text = `${subject}\n\nPlan: ${data.planName} — Tienda: ${data.storeName}\n${data.reactivateUrl ? `Reactivar: ${data.reactivateUrl}\n` : ''}\nSoporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml('Tienda suspendida', body), text };
  },

  /**
   * `subscription.payment-failed.email` — fired when an automatic renewal
   * charge could not be processed. Renders a debt story (the customer was
   * actually billed and the bill actually failed), pointing them at the
   * subscription/payment screen so they can fix the credential.
   *
   * The retry ladder is owned by the renewal cron — this email is the
   * post-retry, customer-visible nudge. Layout mirrors
   * `paymentMethodExpired` / `dunningSoft` (same CTA shape, same banner).
   * TODO(G6): wire from `subscription-payment-retry.job` when attempts are
   * exhausted (currently that path enqueues `subscription.billing.renewal-failed.email`
   * — `paymentFailed` is the dunning-engine fallback path).
   */
  paymentFailed(data: DunningData) {
    const subject = `Tu pago automático no pudo procesarse`;
    const paymentUrl =
      data.retryUrl || `https://<store-slug>.vendix.com/admin/subscription/payment`;
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;">No pudimos procesar tu pago automático</p>
      <p>El cobro de la renovación de tu plan <strong>${data.planName}</strong> para la tienda <strong>${data.storeName}</strong> no se pudo procesar.</p>
      ${data.amountDue ? `<p>Monto pendiente: <strong>${data.amountDue} ${data.currency || ''}</strong>.</p>` : ''}
      <p>Ya intentamos varias veces. Por favor actualiza tu método de pago desde tu panel para evitar la interrupción del servicio.</p>
      <p style="text-align:center;margin:24px 0;">
        <a href="${paymentUrl}" style="display:inline-block;background:#2F6F4E;color:#FFFFFF;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;font-size:16px;">Actualizar método de pago</a>
      </p>
      ${NO_REFUND_NOTICE_HTML}
    `;
    const text =
      `${subject}\n\n` +
      `Plan: ${data.planName} — Tienda: ${data.storeName}\n` +
      (data.amountDue ? `Monto pendiente: ${data.amountDue} ${data.currency || ''}\n` : '') +
      `Ya intentamos varias veces. Actualiza tu método de pago para evitar la interrupción del servicio.\n\n` +
      `Actualizar método: ${paymentUrl}\n\n` +
      `${NO_REFUND_NOTICE_TEXT}\n\nSoporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml('Tu pago no pudo procesarse', body), text };
  },

  /**
   * `subscription.billing.no-credential.email` — el autopago quedó en pausa
   * porque el medio con el que se pagó no puede sostener un cobro recurrente.
   *
   * La causa se dice EXPLÍCITA y en primera línea: *el autopago solo funciona con
   * tarjeta*. La versión anterior hablaba de una "credencial recurrente", término
   * interno que el comerciante no puede accionar — pagó con Nequi o PSE, le
   * dijeron que faltaba una credencial, y volvió a pagar igual. Nadie le dijo qué
   * medio sirve.
   *
   * También se dice que el rearme es automático al guardar la tarjeta: es la
   * conducta real del sistema y evita el segundo pago "por si acaso".
   */
  autoRenewDisabledNoCredential(data: AutoRenewDisabledNoCredentialData) {
    const subject = `Tu autopago quedó en pausa — el autopago solo funciona con tarjeta`;
    const paymentUrl =
      data.paymentUrl ||
      `https://<store-slug>.vendix.com/admin/subscription/payment`;
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;color:#B91C1C;">Tu autopago quedó en pausa</p>
      <p><strong>El autopago solo funciona con tarjeta.</strong> El medio con el que pagaste (por ejemplo Nequi, PSE o una transferencia) no permite cobros automáticos, así que pausamos la renovación automática en vez de intentar un cobro que iba a fallar en silencio.</p>
      <p>Tu pago quedó registrado y tu plan <strong>${data.planName}</strong> (tienda <strong>${data.storeName}</strong>) sigue activo hasta el final del periodo actual. Lo único que quedó en pausa es la renovación automática.</p>
      <p>Guarda una tarjeta desde tu panel y <strong>reactivamos el autopago al instante</strong>, sin que tengas que hacer nada más. Si prefieres no dejar tarjeta, tendrás que pagar cada renovación a mano antes de que termine el periodo.</p>
      <p style="text-align:center;margin:24px 0;">
        <a href="${paymentUrl}" style="display:inline-block;background:#2F6F4E;color:#FFFFFF;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;font-size:16px;">Guardar mi tarjeta</a>
      </p>
      ${NO_REFUND_NOTICE_HTML}
    `;
    const text =
      `${subject}\n\n` +
      `El autopago solo funciona con tarjeta. El medio con el que pagaste (Nequi, PSE o transferencia) no permite cobros automáticos, así que pausamos la renovación automática en vez de intentar un cobro que iba a fallar en silencio.\n\n` +
      `Plan: ${data.planName} — Tienda: ${data.storeName}\n\n` +
      `Tu pago quedó registrado y el plan sigue activo hasta el final del periodo actual. Guarda una tarjeta y reactivamos el autopago al instante.\n\n` +
      `Guardar mi tarjeta: ${paymentUrl}\n\n` +
      `${NO_REFUND_NOTICE_TEXT}\n\nSoporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml('Tu autopago quedó en pausa', body), text };
  },

  /**
   * `subscription.billing.auto-renew-rearmed.email` — el comerciante guardó una
   * tarjeta y el autopago volvió a quedar armado.
   *
   * Simétrico al correo de pausa: avisar solo la pausa deja al comerciante sin
   * confirmación de que su acción sirvió, y esa duda termina en un segundo pago o
   * en un ticket de soporte.
   */
  autoRenewRearmed(data: AutoRenewRearmedData) {
    const subject = `Autopago reactivado — ya renovamos tu plan automáticamente`;
    const manageUrl =
      data.paymentUrl ||
      `https://<store-slug>.vendix.com/admin/subscription/payment`;
    const cardLabel = data.cardLabel ? ` (${data.cardLabel})` : '';
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;color:#2F6F4E;">Tu autopago quedó reactivado</p>
      <p>Guardamos tu tarjeta${cardLabel} y volvimos a activar la renovación automática del plan <strong>${data.planName}</strong> para la tienda <strong>${data.storeName}</strong>.</p>
      <p>De aquí en adelante cobramos con esa tarjeta al final de cada periodo${data.nextChargeAt ? `, el próximo <strong>${data.nextChargeAt}</strong>` : ''}. Te avisamos antes de cada cobro y puedes apagar el autopago cuando quieras desde tu panel.</p>
      <p style="text-align:center;margin:24px 0;">
        <a href="${manageUrl}" style="display:inline-block;background:#2F6F4E;color:#FFFFFF;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;font-size:16px;">Ver mi suscripción</a>
      </p>
      ${NO_REFUND_NOTICE_HTML}
    `;
    const text =
      `${subject}\n\n` +
      `Guardamos tu tarjeta${cardLabel} y volvimos a activar la renovación automática.\n\n` +
      `Plan: ${data.planName} — Tienda: ${data.storeName}\n` +
      (data.nextChargeAt ? `Próximo cobro: ${data.nextChargeAt}\n` : '') +
      `\nPuedes apagar el autopago cuando quieras desde tu panel.\n\n` +
      `Ver mi suscripción: ${manageUrl}\n\n` +
      `${NO_REFUND_NOTICE_TEXT}\n\nSoporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml('Autopago reactivado', body), text };
  },

  /**
   * `subscription.billing.renewal-failed.email` — fired by
   * `BillingWarningProcessor` after the retry budget on an auto-renewal
   * charge is exhausted. Mirrors the bell notification copy (same title,
   * same body) so the email and the in-app badge tell the same story.
   */
  autoRenewChargeFailed(data: AutoRenewChargeFailedData) {
    const subject = `Tu renovación automática falló`;
    const paymentUrl =
      data.paymentUrl ||
      `https://<store-slug>.vendix.com/admin/subscription/payment`;
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;color:#B91C1C;">Tu renovación automática falló</p>
      <p>El cobro automático de tu suscripción <strong>${data.planName}</strong> (tienda <strong>${data.storeName}</strong>) no pudo completarse. Ya intentamos varias veces sin éxito.</p>
      <p>Por favor actualiza tu método de pago para evitar la interrupción del servicio.</p>
      <p style="text-align:center;margin:24px 0;">
        <a href="${paymentUrl}" style="display:inline-block;background:#B91C1C;color:#FFFFFF;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;font-size:16px;">Actualizar método de pago</a>
      </p>
      ${NO_REFUND_NOTICE_HTML}
    `;
    const text =
      `${subject}\n\n` +
      `El cobro automático de tu suscripción no pudo completarse.\n\n` +
      `Plan: ${data.planName} — Tienda: ${data.storeName}\n\n` +
      `Actualiza tu método de pago para evitar la interrupción del servicio.\n\n` +
      `Actualizar método: ${paymentUrl}\n\n` +
      `${NO_REFUND_NOTICE_TEXT}\n\nSoporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml('Renovación automática fallida', body), text };
  },

  /** subscription.next-renewal.email — pre-renewal notice (G8: explicit no-refund disclosure) */
  nextRenewal(data: NextRenewalData) {
    const subject = `Próxima renovación de tu suscripción ${COMPANY_NAME}`;
    const manageBtn = data.manageUrl
      ? `<p style="margin:24px 0;text-align:center;">
           <a href="${data.manageUrl}" style="display:inline-block;background:#2F6F4E;color:#FFFFFF;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;">Gestionar suscripción</a>
         </p>`
      : '';
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;">Recordatorio de renovación</p>
      <p>Tu suscripción al plan <strong>${data.planName}</strong> para la tienda <strong>${data.storeName}</strong> se renovará automáticamente${data.renewsAt ? ` el <strong>${data.renewsAt}</strong>` : ' próximamente'}.</p>
      ${data.amount ? `<p>Monto a cobrar: <strong>${data.amount} ${data.currency || ''}</strong>.</p>` : ''}
      <p>Si deseas cancelar la renovación automática puedes hacerlo desde tu panel antes de la fecha de cobro.</p>
      ${manageBtn}
      ${NO_REFUND_NOTICE_HTML}
    `;
    const text =
      `${subject}\n\n` +
      `Plan: ${data.planName} — Tienda: ${data.storeName}\n` +
      (data.renewsAt ? `Renovación: ${data.renewsAt}\n` : '') +
      (data.amount ? `Monto: ${data.amount} ${data.currency || ''}\n` : '') +
      (data.manageUrl ? `\nGestionar: ${data.manageUrl}\n` : '') +
      `\n${NO_REFUND_NOTICE_TEXT}\n\n` +
      `Soporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml('Próxima renovación', body), text };
  },

  /** subscription.cancellation-immediate.email — TODO: enqueue origin pendiente */
  cancellationImmediate(data: CancellationData) {
    const subject = `Cancelación inmediata de tu suscripción — ${COMPANY_NAME}`;
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;">Tu suscripción ha sido cancelada de inmediato</p>
      <p>Hemos cancelado de manera inmediata tu suscripción al plan <strong>${data.planName}</strong> (tienda <strong>${data.storeName}</strong>).</p>
      <p>El acceso a la tienda ha sido revocado.</p>
      ${NO_REFUND_NOTICE_HTML}
      ${data.reactivateUrl ? `<p style="text-align:center;margin:24px 0;"><a href="${data.reactivateUrl}" style="display:inline-block;background:#2F6F4E;color:#FFFFFF;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;">Suscribirme nuevamente</a></p>` : ''}
    `;
    const text = `${subject}\n\nPlan: ${data.planName} — Tienda: ${data.storeName}\n\n${NO_REFUND_NOTICE_TEXT}\n${data.reactivateUrl ? `\nReactivar: ${data.reactivateUrl}\n` : ''}\nSoporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml('Cancelación inmediata', body), text };
  },

  /** payment-method.expiring.email — TODO: enqueue origin pendiente */
  paymentMethodExpiring(data: PaymentMethodExpiringData) {
    const subject = `Tu método de pago está por vencer — ${COMPANY_NAME}`;
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;">Tu método de pago está por vencer</p>
      <p>El método de pago registrado para <strong>${data.storeName}</strong>${data.cardLast4 ? ` (terminada en <strong>${data.cardLast4}</strong>)` : ''} ${data.expiresOn ? `vence el <strong>${data.expiresOn}</strong>` : 'vence pronto'}.</p>
      <p>Actualízalo para evitar interrupciones en tu suscripción.</p>
      ${data.updateUrl ? `<p style="text-align:center;margin:24px 0;"><a href="${data.updateUrl}" style="display:inline-block;background:#2F6F4E;color:#FFFFFF;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;">Actualizar método de pago</a></p>` : ''}
    `;
    const text = `${subject}\n\nTienda: ${data.storeName}\n${data.cardLast4 ? `Tarjeta: ****${data.cardLast4}\n` : ''}${data.expiresOn ? `Vence: ${data.expiresOn}\n` : ''}${data.updateUrl ? `Actualizar: ${data.updateUrl}\n` : ''}\nSoporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml('Método de pago por vencer', body), text };
  },

  /**
   * payment-method.expired.email — fired by `PaymentMethodExpiryNotifierJob`
   * the day a tokenized card transitions to `state='invalid'` (post-expiry
   * sweep). Includes the canonical NO_REFUND_NOTICE because the customer
   * tends to confuse a missed renewal with a billing dispute.
   */
  paymentMethodExpired(data: PaymentMethodExpiredData) {
    const subject = `Tu tarjeta venció — Actualízala para evitar interrupciones`;
    const cardLine =
      data.cardBrand && data.cardLast4
        ? `${data.cardBrand.toUpperCase()} ****${data.cardLast4}`
        : data.cardLast4
          ? `****${data.cardLast4}`
          : 'tu tarjeta';
    const expiredLine = data.expiredOn
      ? `vencida el <strong>${data.expiredOn}</strong>`
      : 'vencida';
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;color:#B91C1C;">Tu tarjeta venció</p>
      <p>El método de pago registrado para la tienda <strong>${data.storeName}</strong> (<strong>${cardLine}</strong>) está ${expiredLine}.</p>
      <p>Para evitar la interrupción del servicio, actualízalo lo antes posible. Mientras la tarjeta esté vencida, los próximos cobros automáticos fallarán y la suscripción podría entrar en mora.</p>
      ${data.updateUrl ? `<p style="text-align:center;margin:24px 0;"><a href="${data.updateUrl}" style="display:inline-block;background:#B91C1C;color:#FFFFFF;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;font-size:16px;">Actualizar método de pago</a></p>` : ''}
      ${NO_REFUND_NOTICE_HTML}
    `;
    const text =
      `${subject}\n\n` +
      `Tienda: ${data.storeName}\n` +
      `Tarjeta: ${cardLine}\n` +
      (data.expiredOn ? `Venció el: ${data.expiredOn}\n` : '') +
      (data.updateUrl ? `\nActualizar: ${data.updateUrl}\n` : '') +
      `\n${NO_REFUND_NOTICE_TEXT}\n\n` +
      `Soporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml('Tarjeta vencida', body), text };
  },

  /**
   * subscription.payment-method-invalidated-failures.email — fired by
   * `SubscriptionPaymentService.bumpPaymentMethodFailure` when the saved
   * payment method reaches `MAX_CONSECUTIVE_FAILURES` consecutive failed
   * charges and is auto-marked `state='invalid'`. Includes the canonical
   * NO_REFUND_NOTICE because the customer often confuses repeated declines
   * with a billing dispute.
   */
  subscriptionPaymentMethodInvalidatedDueToFailures(
    data: PaymentMethodInvalidatedDueToFailuresData,
  ) {
    const subject = `Tu tarjeta fue desactivada por intentos fallidos`;
    const cardLine =
      data.cardBrand && data.cardLast4
        ? `${data.cardBrand.toUpperCase()} •••• ${data.cardLast4}`
        : data.cardLast4
          ? `•••• ${data.cardLast4}`
          : 'tu tarjeta';
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;color:#B91C1C;">Tu tarjeta fue desactivada</p>
      <p>Después de <strong>${data.consecutiveFailures} intentos de cobro fallidos consecutivos</strong>, hemos marcado la tarjeta <strong>${cardLine}</strong> registrada en la tienda <strong>${data.storeName}</strong> como inválida.</p>
      <p>Por favor, actualiza tu método de pago para evitar la suspensión del servicio. Mientras no exista una tarjeta válida, los próximos cobros automáticos no podrán ejecutarse y la suscripción podría entrar en mora.</p>
      ${data.updateUrl ? `<p style="text-align:center;margin:24px 0;"><a href="${data.updateUrl}" style="display:inline-block;background:#B91C1C;color:#FFFFFF;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;font-size:16px;">Actualizar método de pago</a></p>` : ''}
      ${NO_REFUND_NOTICE_HTML}
    `;
    const text =
      `${subject}\n\n` +
      `Tienda: ${data.storeName}\n` +
      `Tarjeta: ${cardLine}\n` +
      `Intentos fallidos consecutivos: ${data.consecutiveFailures}\n` +
      (data.updateUrl ? `\nActualizar: ${data.updateUrl}\n` : '') +
      `\n${NO_REFUND_NOTICE_TEXT}\n\n` +
      `Soporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml('Tarjeta desactivada', body), text };
  },

  /** retention.offer.email — TODO: enqueue origin pendiente */
  retentionOffer(data: RetentionOfferData) {
    const subject = `Una oferta especial para ti — ${COMPANY_NAME}`;
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;">¡No queremos que te vayas!</p>
      <p>Notamos que tienes una suscripción al plan <strong>${data.planName}</strong> (tienda <strong>${data.storeName}</strong>).</p>
      ${data.offerDescription ? `<p style="background:#ECFDF5;border-left:4px solid #2F6F4E;padding:14px 18px;margin:20px 0;border-radius:8px;">${data.offerDescription}</p>` : '<p>Tenemos una oferta especial para ti. Consulta los detalles ingresando a tu panel.</p>'}
      ${data.acceptUrl ? `<p style="text-align:center;margin:24px 0;"><a href="${data.acceptUrl}" style="display:inline-block;background:#2F6F4E;color:#FFFFFF;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600;">Aceptar oferta</a></p>` : ''}
    `;
    const text = `${subject}\n\nPlan: ${data.planName} — Tienda: ${data.storeName}\n${data.offerDescription ? `\n${data.offerDescription}\n` : ''}${data.acceptUrl ? `\nAceptar: ${data.acceptUrl}\n` : ''}\nSoporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml('Oferta especial', body), text };
  },

  /**
   * `subscription.archived-plan-ending.email` — bucket-aware: 3d/1d/today.
   *
   * Fired by `SubscriptionArchivedPlanNotifierJob` when a store's period is
   * about to end while sitting on a plan that was retired from the catalog
   * (`subscription_plans.state='archived'`). At period end the renewal cron
   * cannot re-bill an unavailable plan and pushes the store into `grace_soft`,
   * so this is the pre-expiry heads-up.
   *
   * COPY CONTRACT — these stores owe NOTHING. The copy must never mention
   * deuda, mora, cobro fallido or refunds; the only ask is "elige un plan del
   * catálogo vigente". The NO_REFUND notice is deliberately omitted for the
   * same reason. Layout intentionally mirrors `trialEnding` (same urgency
   * ladder, same CTA shape).
   */
  archivedPlanEnding(data: ArchivedPlanEndingData) {
    let subject: string;
    let title: string;
    let urgencyMessage: string;
    switch (data.bucket) {
      case 'today':
        subject = '⚠️ Tu plan ya no está disponible: elige uno hoy';
        title = 'Elige un plan hoy';
        urgencyMessage = `<p style="background:#FEE2E2;border-left:4px solid #EF4444;padding:14px 18px;margin:20px 0;border-radius:8px;color:#7F1D1D;">
          <strong>Última oportunidad:</strong> tu periodo actual termina hoy y el
          plan <strong>${data.planName}</strong> ya fue retirado de nuestro catálogo,
          por lo que no puede renovarse. Elige hoy un plan del catálogo vigente
          para que tu tienda siga operando sin interrupciones.
        </p>`;
        break;
      case '1d':
        subject = 'Tu plan fue retirado: elige uno nuevo antes de mañana';
        title = 'Tu plan fue retirado del catálogo';
        urgencyMessage = `<p style="background:#FEF3C7;border-left:4px solid #F59E0B;padding:14px 18px;margin:20px 0;border-radius:8px;color:#78350F;">
          Tu periodo actual termina en menos de 24 horas y el plan
          <strong>${data.planName}</strong> ya fue retirado de nuestro catálogo,
          así que no puede renovarse automáticamente. Elige un plan del catálogo
          vigente para mantener el acceso.
        </p>`;
        break;
      case '3d':
      default:
        subject = 'Tu plan fue retirado del catálogo: elige uno nuevo';
        title = 'Tu plan fue retirado del catálogo';
        urgencyMessage = `<p>El plan <strong>${data.planName}</strong> ya no forma parte
          del catálogo de ${COMPANY_NAME}, por lo que tu periodo actual no podrá
          renovarse sobre ese plan. Tienes unos días para elegir el plan del
          catálogo vigente que mejor se ajuste a tu negocio.</p>`;
    }
    const chooseBtn = data.choosePlanUrl
      ? `<p style="margin:24px 0;text-align:center;">
           <a href="${data.choosePlanUrl}" style="display:inline-block;background:#2F6F4E;color:#FFFFFF;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:600;font-size:16px;">Ver planes disponibles</a>
         </p>`
      : '';
    const body = `
      <p style="font-size:18px;font-weight:600;margin-top:0;">Hola${data.organizationName ? ' ' + data.organizationName : ''},</p>
      ${urgencyMessage}
      <p>Tienda: <strong>${data.storeName}</strong></p>
      <p>Plan retirado: <strong>${data.planName}</strong></p>
      ${data.periodEndsAt ? `<p>Tu periodo actual termina el <strong>${data.periodEndsAt}</strong>.</p>` : ''}
      ${chooseBtn}
      <p style="color:#6B7280;font-size:13px;">No hay ningún pago pendiente de tu parte: este aviso es solo para que puedas cambiar de plan con tiempo. Si el periodo termina sin un plan vigente, la tienda entrará en un margen de gracia corto y luego quedará limitada hasta que actives una suscripción.</p>
    `;
    const text =
      `${subject}\n\n` +
      `Tienda: ${data.storeName}\n` +
      `Plan retirado: ${data.planName}\n` +
      (data.periodEndsAt
        ? `Fin del periodo actual: ${data.periodEndsAt}\n`
        : '') +
      `\nEl plan ${data.planName} ya no forma parte del catálogo de ${COMPANY_NAME} y no puede renovarse. ` +
      `Elige un plan del catálogo vigente para que tu tienda siga operando.\n` +
      (data.choosePlanUrl
        ? `\nVer planes disponibles: ${data.choosePlanUrl}\n`
        : '') +
      `\nNo tienes ningún pago pendiente: este aviso es solo para que cambies de plan con tiempo.\n` +
      `\nSoporte: ${SUPPORT_EMAIL}`;
    return { subject, html: wrapHtml(title, body), text };
  },
};

// Exposed for tests.
export const __NO_REFUND_NOTICE__ = NO_REFUND_NOTICE_TEXT;
