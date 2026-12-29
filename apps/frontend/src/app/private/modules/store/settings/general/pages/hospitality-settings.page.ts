import { Component, DestroyRef, computed, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';

import { HospitalityIcalChannelsComponent } from '../../../hospitality/channels/components/ical-channels/ical-channels.component';
import { AlertBannerComponent } from '../../../../../../shared/components/alert-banner/alert-banner.component';
import { HospitalitySettingsForm } from '../components/hospitality-settings-form/hospitality-settings-form.component';
import { HospitalityGuestMessagesForm } from '../components/hospitality-guest-messages-form/hospitality-guest-messages-form.component';
import { SettingsSectionComponent } from '../components/settings-section/settings-section.component';
import { DEFAULT_HOSPITALITY } from '../hospitality-defaults.constant';
import { GeneralSettingsStore } from '../services/general-settings.store';
import { HospitalitySettings } from '../../../../../../core/models/store-settings.interface';

/** Typing in a text field emits per keystroke; one save per pause. */
const AUTOSAVE_DELAY_MS = 600;

/**
 * Pestaña «Hotelería» — industria hospitality (H0.5).
 *
 * Igual que «Mesas»: sin guard de industria en la ruta (la cascada de
 * industrias puede no estar hidratada); el shell oculta la pestaña y la página
 * avisa si la tienda no es un hotel.
 */
@Component({
  selector: 'app-hospitality-settings-page',
  standalone: true,
  imports: [
    AlertBannerComponent,
    SettingsSectionComponent,
    HospitalitySettingsForm,
    HospitalityGuestMessagesForm,
    HospitalityIcalChannelsComponent,
  ],
  template: `
    <div class="settings-page">
      @if (!store.isHospitality()) {
        <app-alert-banner variant="info" icon="info">
          Estos ajustes sólo surten efecto en tiendas con industria
          «Hotelería». Agrégala en Negocio → Tipos de Negocio para que la
          pestaña aparezca en el menú de secciones.
        </app-alert-banner>
      }

      @if (store.isHospitality() && !(hospitality().rnt_number ?? '').trim()) {
        <!-- H4.3 / D14 — informative only: the hotel keeps operating without it. -->
        <app-alert-banner variant="info" icon="info" data-testid="rnt-missing-notice">
          Aún no registras el Registro Nacional de Turismo (RNT). El hotel opera
          igual; mientras falte, no se aplica la exención de IVA a extranjeros y el
          número no sale en la confirmación de la reserva, los tickets ni las facturas.
        </app-alert-banner>
      }

      <app-settings-section
        anchorId="section-hospitality"
        icon="hotel"
        iconTone="teal"
        title="Hotelería"
        hint="Las horas usan la zona horaria de la tienda. Cada cambio se guarda solo.">
        <app-hospitality-settings-form
          [settings]="hospitality()"
          (settingsChange)="queueSave($event)" />
      </app-settings-section>

      <!-- H8.2 — automatic guest emails. -->
      <app-settings-section
        anchorId="section-guest-messages"
        icon="mail"
        iconTone="blue"
        title="Correos al huésped"
        hint="Se envían solos al correo del huésped titular de la reserva.">
        <app-hospitality-guest-messages-form
          [settings]="hospitality()"
          (settingsChange)="queueSave($event)" />
      </app-settings-section>

      <!-- R2 — former "Canales" screen; /admin/hospitality/channels lands here. -->
      <app-settings-section
        anchorId="section-ical"
        icon="calendar-check"
        iconTone="purple"
        title="Calendarios externos (Airbnb, Booking…)"
        hint="Comparte la disponibilidad de cada habitación con Airbnb o Booking y bloquea aquí las fechas que vendan ellos.">
        <app-hospitality-ical-channels (ready)="scrollToFragment()" />
      </app-settings-section>
    </div>
  `,
  styleUrls: ['./_settings-page.scss'],
})
export class HospitalitySettingsPage {
  protected readonly store = inject(GeneralSettingsStore);

  protected readonly hospitality = computed<HospitalitySettings>(() => ({
    ...DEFAULT_HOSPITALITY,
    ...this.store.settings().hospitality,
  }));

  private pending: Partial<HospitalitySettings> = {};
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    // Leaving the tab mid-pause still saves the last change.
    inject(DestroyRef).onDestroy(() => this.flushSave());
  }

  /** U17 — autosave: the form emits only its valid fields; they merge over the saved block. */
  protected queueSave({ rnt_number, ...patch }: Partial<HospitalitySettings>): void {
    this.pending = { ...this.pending, ...patch };
    // QUI-1441 — the form repeats every field, and Datos fiscales edits the RNT too:
    // only one typed here is sent, so a tab left open does not bring the old one back.
    if (rnt_number === (this.hospitality().rnt_number ?? '').trim()) delete this.pending.rnt_number;
    else if (rnt_number !== undefined) this.pending.rnt_number = rnt_number;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flushSave(), AUTOSAVE_DELAY_MS);
  }

  private flushSave(): void {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const value: HospitalitySettings = { ...this.hospitality(), ...this.pending };
    const sent: Partial<HospitalitySettings> = { ...value };
    if (this.pending.rnt_number === undefined) delete sent.rnt_number;
    this.pending = {};
    this.store.saveSectionNow('hospitality', value, sent, (saved) => {
      // Shows the RNT changed elsewhere, unless there is something newer on this screen.
      const rnt = saved.hospitality?.rnt_number;
      if (this.saveTimer || this.store.settings().hospitality !== value) return;
      if (rnt !== undefined && rnt !== value.rnt_number) {
        this.store.syncPersistedSetting('hospitality.rnt_number', rnt);
      }
    });
  }

  /** `#section-ical` from the old Canales URL; the router has no anchor scrolling. */
  private readonly fragment = inject(ActivatedRoute).snapshot.fragment;

  /** Scroll once the lists render, otherwise the page is too short to reach it. */
  protected scrollToFragment(): void {
    if (this.fragment) document.getElementById(this.fragment)?.scrollIntoView({ block: 'start' });
  }
}
