import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  model,
  signal,
} from '@angular/core';

import { ModalComponent } from '../modal/modal.component';
import { ButtonComponent } from '../button/button.component';
import { IconComponent } from '../icon/icon.component';
import type { IconName } from '../icon/icons.registry';
import { ToastService } from '../toast/toast.service';
import { PrintDialogDetectorService } from '../../services/print/print-dialog-detector.service';

/** Chromium flag that sends every print job to the default printer, no dialog. */
export const KIOSK_PRINTING_FLAG = '--kiosk-printing';

/** Windows shortcut target: Chrome's executable, the flag, then the POS URL. */
export function buildWindowsShortcutTarget(posUrl: string): string {
  return `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" ${KIOSK_PRINTING_FLAG} ${posUrl}`;
}

/** macOS Terminal command: opens Chrome with the flag on the POS URL. */
export function buildMacCommand(posUrl: string): string {
  return `open -na "Google Chrome" --args ${KIOSK_PRINTING_FLAG} ${posUrl}`;
}

/**
 * Step-by-step guide to print without the browser dialog (QUI-951).
 *
 * A web page cannot print silently; the browser can, when started with
 * `--kiosk-printing`. This modal explains that per-device setup so the
 * cashier stops seeing the dialog where margins, scale or printer get changed
 * and the ticket comes out cut. Nothing is installed.
 */
@Component({
  selector: 'app-direct-print-guide-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ModalComponent, ButtonComponent, IconComponent],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      title="Imprimir sin el cuadro de impresión"
      subtitle="Configuración por equipo, sin instalar programas"
      size="lg"
    >
      <div class="space-y-5 text-sm text-text-primary">
        <div
          class="flex items-start gap-3 p-3 rounded-xl border"
          [class]="statusClass()"
          data-testid="direct-print-status"
        >
          <app-icon [name]="statusIcon()" [size]="18" class="shrink-0 mt-0.5"></app-icon>
          <p>{{ statusText() }}</p>
        </div>

        <p class="text-text-secondary">
          El navegador no deja que una página imprima sola: siempre abre su cuadro de
          impresión, donde se pueden cambiar márgenes, escala o impresora y el tiquete
          vuelve a salir cortado. Google Chrome y Microsoft Edge sí imprimen directo
          cuando se abren con la opción <code class="px-1 rounded bg-surface-secondary">{{ flag }}</code>:
          envían cada impresión a la impresora predeterminada del equipo, con el papel y
          los márgenes que ya define Vendix en Formatos de impresión.
        </p>

        <div
          class="flex items-start gap-3 p-3 rounded-xl border border-amber-500/30 bg-amber-500/10"
          data-testid="direct-print-scope-warning"
        >
          <app-icon name="triangle-alert" [size]="18" class="shrink-0 mt-0.5"></app-icon>
          <p>
            <strong>Afecta todo lo que imprimas desde ese Chrome.</strong> Facturas en hoja
            carta, cotizaciones, reportes y también otras páginas web saldrán sin cuadro en la
            impresora predeterminada, es decir, en la del tiquete. Si en esta caja también
            imprimes en hoja carta, usa otro navegador para eso o abre el POS con un perfil
            aparte agregando <code class="px-1 rounded bg-surface-secondary">--user-data-dir</code>
            (en Windows, <code class="px-1 rounded bg-surface-secondary">--user-data-dir="C:\\VendixPOS"</code>;
            en macOS, <code class="px-1 rounded bg-surface-secondary">--user-data-dir="$HOME/VendixPOS"</code>
            después de <code class="px-1 rounded bg-surface-secondary">--args</code>):
            así el Chrome normal sigue mostrando el cuadro (en ese perfil nuevo repite el paso 2).
          </p>
        </div>

        <section class="space-y-2">
          <h3 class="font-semibold">1. Deja la impresora del tiquete como predeterminada</h3>
          <ul class="list-disc pl-5 space-y-1 text-text-secondary">
            <li>
              <strong>Windows:</strong> Configuración › Bluetooth y dispositivos › Impresoras y
              escáneres. Desactiva «Permitir que Windows administre la impresora
              predeterminada», abre la impresora del tiquete y elige «Establecer como
              predeterminada».
            </li>
            <li>
              <strong>macOS:</strong> Ajustes del Sistema › Impresoras y escáneres ›
              «Impresora predeterminada».
            </li>
          </ul>
        </section>

        <section class="space-y-2">
          <h3 class="font-semibold">2. Imprime una vez con el cuadro y deja los valores correctos</h3>
          <p class="text-text-secondary">
            Imprime un tiquete de prueba desde el POS. En el cuadro elige la impresora del
            tiquete, Márgenes «Predeterminados», Escala «Predeterminada» (100 %) y activa
            «Gráficos de fondo». Chrome recuerda estos valores y los usa al imprimir directo.
          </p>
        </section>

        <section class="space-y-2">
          <h3 class="font-semibold">3. Abre el POS con impresión directa</h3>
          <p class="text-text-secondary">
            Antes, sal de Chrome por completo: en Windows cierra todas sus ventanas y revisa el
            ícono junto al reloj (Chrome no debe quedar en segundo plano); en macOS cerrar las
            ventanas no basta, usa Chrome › Salir de Google Chrome (⌘Q).
          </p>

          <p class="font-medium">Windows: crea un acceso directo</p>
          <ol class="list-decimal pl-5 space-y-1 text-text-secondary">
            <li>Clic derecho en el escritorio › Nuevo › Acceso directo.</li>
            <li>Pega esta ubicación (si Chrome está en otra carpeta, ajusta la ruta entre comillas):</li>
          </ol>
          <div class="flex items-stretch gap-2">
            <code
              class="flex-1 min-w-0 break-all px-3 py-2 rounded-lg bg-surface-secondary border border-border text-xs"
              data-testid="direct-print-windows-target"
            >{{ windowsTarget() }}</code>
            <app-button variant="outline" size="sm" (clicked)="copy('windows', windowsTarget())">
              <app-icon [name]="copied() === 'windows' ? 'check-circle' : 'copy'" [size]="14" slot="icon"></app-icon>
              {{ copied() === 'windows' ? 'Copiado' : 'Copiar' }}
            </app-button>
          </div>
          <ol start="3" class="list-decimal pl-5 space-y-1 text-text-secondary">
            <li>Nómbralo «Vendix POS» y ábrelo siempre desde ese acceso directo.</li>
            <li>
              ¿Ya tienes un acceso directo de Chrome? Clic derecho › Propiedades › Destino, y
              agrega <code class="px-1 rounded bg-surface-secondary">{{ flag }}</code> después de las comillas.
              En Microsoft Edge es igual, con la ruta de <code class="px-1 rounded bg-surface-secondary">msedge.exe</code>.
            </li>
          </ol>

          <p class="font-medium pt-2">macOS: abre Chrome desde Terminal</p>
          <div class="flex items-stretch gap-2">
            <code
              class="flex-1 min-w-0 break-all px-3 py-2 rounded-lg bg-surface-secondary border border-border text-xs"
              data-testid="direct-print-mac-command"
            >{{ macCommand() }}</code>
            <app-button variant="outline" size="sm" (clicked)="copy('mac', macCommand())">
              <app-icon [name]="copied() === 'mac' ? 'check-circle' : 'copy'" [size]="14" slot="icon"></app-icon>
              {{ copied() === 'mac' ? 'Copiado' : 'Copiar' }}
            </app-button>
          </div>
        </section>

        <section class="space-y-2">
          <h3 class="font-semibold">4. Comprueba</h3>
          <p class="text-text-secondary">
            Imprime un tiquete: debe salir sin que aparezca el cuadro. Vendix lo detecta y deja
            de mostrar el aviso en esta caja. Si vuelve a aparecer el cuadro, Chrome se abrió sin
            el acceso directo.
          </p>
        </section>

        <section class="space-y-1">
          <h3 class="font-semibold">Para volver al cuadro de impresión</h3>
          <p class="text-text-secondary">
            Abre Chrome normalmente o quita <code class="px-1 rounded bg-surface-secondary">{{ flag }}</code>
            del acceso directo. Para cambiar de impresora, cambia la predeterminada del equipo:
            con esta opción Chrome no deja elegir impresora por documento.
          </p>
        </section>
      </div>

      <div slot="footer" class="flex justify-end">
        <app-button variant="primary" (clicked)="isOpen.set(false)">Entendido</app-button>
      </div>
    </app-modal>
  `,
})
export class DirectPrintGuideModalComponent {
  private readonly detector = inject(PrintDialogDetectorService);
  private readonly toast = inject(ToastService);

  readonly isOpen = model<boolean>(false);

  readonly flag = KIOSK_PRINTING_FLAG;
  readonly copied = signal<'windows' | 'mac' | null>(null);

  /** The guide points the shortcut straight at this store's POS. */
  private readonly posUrl = `${globalThis.location?.origin ?? ''}/admin/pos`;
  readonly windowsTarget = signal(buildWindowsShortcutTarget(this.posUrl)).asReadonly();
  readonly macCommand = signal(buildMacCommand(this.posUrl)).asReadonly();

  readonly statusText = computed(() => {
    switch (this.detector.mode()) {
      case 'direct':
        return 'Este equipo ya imprime directo: la última impresión salió sin el cuadro.';
      case 'dialog':
        return 'Este equipo muestra el cuadro de impresión. Sigue los pasos para imprimir directo.';
      default:
        return 'Aún no sabemos cómo imprime este equipo. Lo sabremos tras la próxima impresión.';
    }
  });

  readonly statusIcon = computed<IconName>(() =>
    this.detector.mode() === 'direct' ? 'check-circle' : this.detector.mode() === 'dialog' ? 'triangle-alert' : 'info',
  );

  readonly statusClass = computed(() => {
    switch (this.detector.mode()) {
      case 'direct':
        return 'border-emerald-500/30 bg-emerald-500/10';
      case 'dialog':
        return 'border-amber-500/30 bg-amber-500/10';
      default:
        return 'border-border bg-surface-secondary';
    }
  });

  copy(which: 'windows' | 'mac', text: string): void {
    const clipboard = globalThis.navigator?.clipboard;
    if (!clipboard) {
      this.notifyCopyFailed();
      return;
    }
    clipboard
      .writeText(text)
      .then(() => this.copied.set(which))
      .catch(() => this.notifyCopyFailed());
  }

  private notifyCopyFailed(): void {
    this.copied.set(null);
    this.toast.warning('No se pudo copiar. Selecciona el texto y cópialo a mano.');
  }
}
