import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import {
  AlertBannerComponent,
  ButtonComponent,
  IconComponent,
  ScrollableTabsComponent,
  SpinnerComponent,
  type ScrollableTab,
} from '../../../../../../shared/components';
import { formatStoreDateTime } from '../../../../../../shared/utils/date.util';
import { AssistantGmailCode } from '../../interfaces/payment-assistant.interface';

export type AssistantGuideTab = 'bancolombia' | 'gmail' | 'outlook';

/** Sender domain of Bancolombia alerts (same as `SUPPORTED_BANKS` in the backend). */
export const BANCOLOMBIA_SENDER_DOMAIN = 'notificacionesbancolombia.com';

/**
 * QUI-1197 F3 · Guía corta dentro de la pantalla (S3): qué activar en el banco
 * y cómo reenviar los avisos desde Gmail u Outlook. En Gmail muestra el código
 * de confirmación de reenvío cuando Vendix lo recibe.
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
            <li>Sigue con la pestaña de tu correo (Gmail u Outlook) para reenviarlos a Vendix.</li>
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
              y confirma. Gmail envía un código a esa dirección y Vendix lo muestra aquí abajo.
            </li>
            <li>Escribe el código en Gmail y pulsa <strong>Verificar</strong>.</li>
            <li>
              Crea un filtro para reenviar solo los avisos del banco: en la búsqueda escribe
              <span class="font-mono">from:{{ senderDomain }}</span>, pulsa
              <strong>Crear filtro</strong>, marca <strong>Reenviarlo a</strong> y elige la dirección de Vendix.
              Así no se reenvía el resto de tu correo.
            </li>
          </ol>

          <div class="mt-4 rounded-xl border border-border bg-background p-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <p class="text-sm font-semibold">Código de confirmación de Gmail</p>
              @if (canEdit()) {
                <app-button variant="ghost" size="sm" [loading]="loadingCode()" (clicked)="refreshCode.emit()">
                  <app-icon slot="icon" name="refresh-cw" [size]="14" />
                  Buscar código
                </app-button>
              }
            </div>
            @if (!canEdit()) {
              <p class="mt-1 text-xs text-text-secondary">Solo quien puede validar pagos ve el código.</p>
            } @else if (loadingCode() && !visibleCode()) {
              <div class="mt-2"><app-spinner size="sm" /></div>
            } @else if (visibleCode(); as code) {
              <p class="mt-2 font-mono text-2xl font-bold tracking-widest text-primary">{{ code.code }}</p>
              @if (code.expires_at) {
                <p class="mt-1 text-xs text-text-secondary">Vigente hasta {{ formatDate(code.expires_at) }}.</p>
              }
            } @else {
              <p class="mt-1 text-xs text-text-secondary">
                Aún no llega el código. Agrega la dirección en Gmail y pulsa «Buscar código» en unos segundos.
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
              Condición: <strong>De</strong> contiene <span class="font-mono">{{ senderDomain }}</span>.
            </li>
            <li>
              Acción: <strong>Reenviar a</strong> la dirección de Vendix
              @if (address()) {
                (<span class="font-mono break-all">{{ address() }}</span>)
              }
              y guarda la regla.
            </li>
            <li>Pulsa «Probar» en esta pantalla y reenvía un aviso para confirmar que llega.</li>
          </ol>
          <app-alert-banner class="mt-4" variant="warning" icon="alert-triangle">
            En cuentas de Microsoft 365 de empresa, el administrador puede tener bloqueado el reenvío a correos
            externos. Si el aviso no llega, pídele que lo permita para esta dirección.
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
  readonly tabs: ScrollableTab[] = [
    { id: 'bancolombia', label: 'Bancolombia', icon: 'landmark' },
    { id: 'gmail', label: 'Gmail', icon: 'mail' },
    { id: 'outlook', label: 'Outlook', icon: 'mail' },
  ];
  readonly active = signal<AssistantGuideTab>('bancolombia');

  /** The Gmail code only while it is valid. */
  readonly visibleCode = computed(() => {
    const code = this.gmailCode();
    if (!code?.available || !code.code) return null;
    if (code.expires_at && new Date(code.expires_at).getTime() <= Date.now()) return null;
    return code;
  });

  select(id: string): void {
    if (id !== 'bancolombia' && id !== 'gmail' && id !== 'outlook') return;
    this.active.set(id);
    // Opening the Gmail guide looks for the code, so nobody has to press «Buscar código» first.
    if (id === 'gmail' && this.canEdit() && !this.visibleCode() && !this.loadingCode()) this.refreshCode.emit();
  }

  formatDate(value: string): string {
    return formatStoreDateTime(value, this.timezone());
  }
}
