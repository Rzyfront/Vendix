import { Component, inject } from '@angular/core';

import { ReservationsSettingsForm } from '../components/reservations-settings-form/reservations-settings-form.component';
import { SettingsSectionComponent } from '../components/settings-section/settings-section.component';
import { GeneralSettingsStore } from '../services/general-settings.store';

/**
 * Pestaña «Reservas» — rediseño de citas, fase 2.
 *
 * Siempre visible: cualquier tienda con reservas habilitadas se beneficia de la
 * política, y apagar `allow_direct_reschedule` convierte el reagendamiento de
 * un clic del cliente en una aprobación pendiente del administrador.
 */
@Component({
  selector: 'app-reservations-settings-page',
  standalone: true,
  imports: [SettingsSectionComponent, ReservationsSettingsForm],
  template: `
    <div class="settings-page">
      <app-settings-section
        anchorId="section-reservations"
        icon="calendar-clock"
        iconTone="teal"
        title="Reservas"
        hint="Al apagar el reagendamiento directo, cada cambio de cita queda pendiente de tu aprobación.">
        <!-- Fallback a { allow_direct_reschedule: true, allow_bookings_without_payment: true }
             cuando la tienda nunca persistió esta sección — preserva la UX
             heredada (reagenda directa + agenda sin pago) hasta que el
             operador opte explícitamente por algo distinto. -->
        <app-reservations-settings-form
          [settings]="
            store.settings().reservations || { allow_direct_reschedule: true, allow_bookings_without_payment: true }
          "
          (settingsChange)="store.onSectionChange('reservations', $event)" />
      </app-settings-section>
    </div>
  `,
  styleUrls: ['./_settings-page.scss'],
})
export class ReservationsSettingsPage {
  protected readonly store = inject(GeneralSettingsStore);
}
