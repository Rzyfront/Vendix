import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import {
  AlertBannerComponent,
  ButtonComponent,
  IconComponent,
  ScrollableTabsComponent,
  SpinnerComponent,
  type ScrollableTab,
} from '../../../../../../shared/components';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import { AssistantGmailCode } from '../../interfaces/payment-assistant.interface';

export type AssistantGuideTab = 'bancolombia' | 'nequi' | 'gmail' | 'outlook';

/** Sender domain of Bancolombia alerts (the main one in `SUPPORTED_BANKS`, backend). */
export const BANCOLOMBIA_SENDER_DOMAIN = 'notificacionesbancolombia.com';
/** Visible sender of Nequi notices (`sender_addresses` in `SUPPORTED_BANKS`, backend). */
export const NEQUI_SENDER = 'notificaciones@nequi.com.co';

/**
 * QUI-1197 F3 · Guía corta dentro de la pantalla (S3): qué activar en el banco
 * y cómo hacer llegar los avisos desde Gmail (reenviar) u Outlook (redirigir:
 * «Reenviar a» cambia el remitente y el aviso se descarta). En Gmail muestra el
 * código de confirmación o, si no lo hay, el enlace de Google para que lo abra
 * la persona; nunca se abre solo.
 */
@Component({
  selector: 'app-assistant-guide',
  standalone: true,
  imports: [AlertBannerComponent, ButtonComponent, IconComponent, ScrollableTabsComponent, SpinnerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-scrollable-tabs
      [tabs]="tabs"
      [activeTab]="active()"
      size="sm"
      ariaLabel="Guía de configuración"
      (tabChange)="select($event)"
    />

    <div class="mt-4 text-sm text-text-primary">
      @switch (active()) {
        @case ('bancolombia') {
          <ol class="list-decimal space-y-2 pl-5">
            <li>
              Entra a la App Bancolombia o a la Sucursal Virtual Personas y abre la configuración de
              <strong>alertas y notificaciones</strong>.
            </li>
            <li>
              Activa la alerta de <strong>transferencias y pagos recibidos</strong> y elige como canal el
              <strong>correo electrónico</strong> de tu negocio.
            </li>
            <li>
              Haz o pide una transferencia de prueba pequeña y revisa que el aviso llegue a ese correo. Los avisos
              llegan desde el dominio <span class="font-mono">{{ senderDomain }}</span>.
            </li>
            <li>Sigue con la pestaña de tu correo (Gmail u Outlook) para que lleguen a Vendix.</li>
          </ol>
        }
        @case ('nequi') {
          <ol class="list-decimal space-y-2 pl-5">
            <li>
              Revisa en la app Nequi que tu <strong>correo electrónico</strong> esté al día: ahí llegan los avisos,
              desde <span class="font-mono break-all">{{ nequiSender }}</span>.
            </li>
            <li>
              Escribe ese mismo correo en <strong>Remitente autorizado</strong>, en esta pantalla. El aviso de Nequi no
              dice a qué cuenta llegó el dinero, así que Vendix lo comprueba con tu correo.
            </li>
            <li>
              En tu cuenta bancaria de Vendix escribe <strong>Nequi</strong> como banco y elígela en
              <strong>Cuentas de destino</strong>. Si tienes más de una cuenta Nequi, una persona confirma cada pago.
            </li>
            <li>Sigue con la pestaña de tu correo (Gmail u Outlook) para que los avisos lleguen a Vendix.</li>
          </ol>
        }
        @case ('gmail') {
          <ol class="list-decimal space-y-2 pl-5">
            <li>
              En Gmail, abre <strong>Configuración → Ver toda la configuración → Reenvío y correo POP/IMAP</strong>
              y pulsa <strong>Agregar una dirección de reenvío</strong>.
            </li>
            <li>
              Pega la dirección de Vendix
              @if (address()) {
                (<span class="font-mono break-all">{{ address() }}</span>)
              }
              y confirma. Gmail envía a esa dirección un código o un enlace, y Vendix lo muestra aquí abajo.
            </li>
            <li>
              Si aparece un código, escríbelo en Gmail y pulsa <strong>Verificar</strong>. Si aparece un botón, púlsalo
              y confirma en la página de Google.
            </li>
            <li>Deja <strong>desactivado</strong> el reenvío de todo tu correo.</li>
            <li>
              Crea un filtro para reenviar solo los avisos del banco: en la búsqueda escribe
              <span class="font-mono">from:{{ senderDomain }}</span> (Bancolombia) o
              <span class="font-mono break-all">from:{{ nequiSender }}</span> (Nequi), pulsa
              <strong>Crear filtro</strong>, marca <strong>Reenviarlo a</strong> y elige la dirección de Vendix.
              Así no se reenvía el resto de tu correo.
            </li>
          </ol>

          <div class="mt-4 rounded-xl border border-border bg-background p-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <p class="text-sm font-semibold">Confirmación de Gmail</p>
              @if (canEdit()) {
                <app-button variant="ghost" size="sm" [loading]="loadingCode()" (clicked)="refreshCode.emit()">
                  <app-icon slot="icon" name="refresh-cw" [size]="14" />
                  Buscar confirmación
                </app-button>
              }
            </div>
            @if (!canEdit()) {
              <p class="mt-1 text-xs text-text-secondary">Solo quien puede validar pagos ve esta confirmación.</p>
            } @else if (loadingCode() && !visibleCode()) {
              <div class="mt-2"><app-spinner size="sm" /></div>
            } @else if (visibleCode(); as code) {
              @if (code.code) {
                <p class="mt-2 font-mono text-2xl font-bold tracking-widest text-primary">{{ code.code }}</p>
              } @else {
                <p class="mt-1 text-xs text-text-secondary">
                  Gmail envió un enlace en lugar de un código. Ábrelo solo si fuiste tú quien agregó la dirección de
                  Vendix en tu Gmail.
                </p>
                <a
                  [href]="code.link"
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="gmail-confirm-link"
                  class="mt-2 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-primary px-4 text-sm font-semibold text-white hover:opacity-90"
                >
                  <app-icon name="external-link" [size]="16" />
                  Confirmar en Google
                </a>
              }
              @if (code.expires_at) {
                <p class="mt-1 text-xs text-text-secondary">Vigente hasta {{ formatDate(code.expires_at) }}.</p>
              }
            } @else {
              <p class="mt-1 text-xs text-text-secondary">
                Aún no llega la confirmación. Agrega la dirección en Gmail y pulsa «Buscar confirmación» en unos segundos.
              </p>
            }
          </div>
        }
        @case ('outlook') {
          <ol class="list-decimal space-y-2 pl-5">
            <li>
              En Outlook, abre <strong>Configuración → Correo → Reglas</strong> y pulsa
              <strong>Agregar nueva regla</strong>.
            </li>
            <li>
              Condición: <strong>De</strong> contiene <span class="font-mono">{{ senderDomain }}</span> (Bancolombia) o
              <span class="font-mono break-all">{{ nequiSender }}</span> (Nequi).
            </li>
            <li>
              Acción: <strong>Redirigir a</strong> la dirección de Vendix
              @if (address()) {
                (<span class="font-mono break-all">{{ address() }}</span>)
              }
              y guarda la regla. <strong>No elijas «Reenviar a»</strong>: cambia el remitente y Vendix descarta el aviso.
            </li>
            <li>
              Pulsa «Probar» en esta pantalla y pide una transferencia pequeña. No reenvíes a mano un correo viejo.
            </li>
          </ol>
          <app-alert-banner class="mt-4" variant="warning" icon="alert-triangle">
            En cuentas de Microsoft 365 de empresa, el administrador puede tener bloqueado el envío automático a
            correos externos. Si el aviso no llega, pídele que lo permita para esta dirección.
          </app-alert-banner>
        }
      }
    </div>
  `,
})
export class AssistantGuideComponent {
  readonly address = input<string | null>(null);
  readonly gmailCode = input<AssistantGmailCode | null>(null);
  readonly loadingCode = input(false);
  readonly canEdit = input(false);
  readonly timezone = input<string>('America/Bogota');
  readonly refreshCode = output<void>();

  readonly senderDomain = BANCOLOMBIA_SENDER_DOMAIN;
  readonly nequiSender = NEQUI_SENDER;
  readonly tabs: ScrollableTab[] = [
    { id: 'bancolombia', label: 'Bancolombia', icon: 'landmark' },
    { id: 'nequi', label: 'Nequi', icon: 'landmark' },
    { id: 'gmail', label: 'Gmail', icon: 'mail' },
    { id: 'outlook', label: 'Outlook', icon: 'mail' },
  ];
  readonly active = signal<AssistantGuideTab>('bancolombia');

  /** The Gmail confirmation (code or Google link) only while it is valid. */
  readonly visibleCode = computed(() => {
    const code = this.gmailCode();
    if (!code?.available || (!code.code && !code.link)) return null;
    if (code.expires_at && new Date(code.expires_at).getTime() <= Date.now()) return null;
    return code;
  });

  select(id: string): void {
    if (id !== 'bancolombia' && id !== 'nequi' && id !== 'gmail' && id !== 'outlook') return;
    this.active.set(id);
    // Opening the Gmail guide looks for the confirmation, so nobody has to press «Buscar confirmación» first.
    if (id === 'gmail' && this.canEdit() && !this.visibleCode() && !this.loadingCode()) this.refreshCode.emit();
  }

  formatDate(value: string): string {
    return formatPanelDateTime(value, this.timezone());
  }
}
