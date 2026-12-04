import { Component, model } from '@angular/core';

import {
  ButtonComponent,
  ModalComponent,
} from '../../../../../../shared/components/index';

/** Static help: how to close fiscal year 2026 by hand (temporary until the automatic year-end close exists). */
@Component({
  selector: 'vendix-close-year-guide-modal',
  standalone: true,
  imports: [ModalComponent, ButtonComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Cómo cerrar el año 2026"
      subtitle="Guía temporal con asientos manuales"
      size="lg"
    >
      <div class="p-4 space-y-4 max-h-[70vh] overflow-y-auto text-sm text-text-primary">
        <div class="p-3 rounded-xl border border-warning bg-warning-light text-text-primary">
          Esta guía es temporal: sirve hasta que exista el cierre automático
          del año. Los ajustes de diciembre se pueden hacer hasta que cierres
          el periodo; la reapertura con motivo llegará con el cierre
          automático.
        </div>

        <ol class="list-decimal pl-5 space-y-3">
          <li>
            <strong>Deja diciembre 2026 completo, sin cerrarlo todavía.</strong>
            Abre la prevalidación de «Cerrar periodo» para ver borradores,
            documentos sin asiento y conciliaciones pendientes, y resuélvelos.
          </li>
          <li>
            <strong>Revisa el Estado de resultados</strong> de enero a
            diciembre 2026 y confirma que las cifras son las que vas a
            presentar.
          </li>
          <li>
            <strong>Con diciembre aún abierto, crea un asiento manual fechado
            31/12/2026</strong> que deje en cero las cuentas de resultado:
            <ul class="list-disc pl-5 mt-1 space-y-1">
              <li>Ingresos (clase 4): débito por su saldo.</li>
              <li>Gastos (clase 5): crédito por su saldo.</li>
              <li>Costos de ventas (clase 6): crédito por su saldo.</li>
              <li>
                Costos de producción (clase 7), si aplica: crédito por su
                saldo.
              </li>
            </ul>
            <p class="mt-1">
              La diferencia va a la cuenta <strong>3605 «Utilidad del
              ejercicio»</strong> (crédito, si hubo utilidad) o a la
              <strong>3610 «Pérdida del ejercicio»</strong> (débito, si hubo
              pérdida).
            </p>
          </li>
          <li>
            <strong>Cierra diciembre 2026</strong> con «Cerrar periodo». Un
            periodo cerrado ya no admite asientos.
          </li>
          <li>
            <strong>Al abrir 2027</strong>, traslada el saldo de 3605 / 3610 a
            <strong>3705 «Utilidades acumuladas»</strong> /
            <strong>3710 «Pérdidas acumuladas»</strong> con otro asiento
            manual.
          </li>
          <li>
            <strong>Verifica en el Balance general de enero 2027</strong> que
            «Resultado del ejercicio 2027» arranca en $0, que ya no aparece
            «Resultados de ejercicios anteriores sin trasladar» y que dice
            «Balanceado».
          </li>
        </ol>
      </div>
      <div slot="footer">
        <div
          class="flex items-center justify-end gap-3 p-3 bg-[var(--color-surface-secondary)] rounded-b-xl border-t border-border"
        >
          <app-button variant="primary" (clicked)="isOpen.set(false)">
            Entendido
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class CloseYearGuideModalComponent {
  readonly isOpen = model<boolean>(false);
}
