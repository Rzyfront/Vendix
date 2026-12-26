import { Component, effect, input, output, signal } from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import { SettingRowComponent } from '../../../center/components/setting-row.component';

/**
 * Local mirror of `ReservationsSettings`. Kept separate from the
 * `core/models/store-settings.interface.ts` declaration so this
 * component stays self-contained — the parent's `settingsChange`
 * handler already coerces the shape.
 */
export interface ReservationsSettings {
  /**
   * When true (default), customers reschedule a booking with a single
   * click — the booking moves to the new slot immediately and the
   * admin gets an in-app broadcast. When false, the customer's
   * reschedule becomes a PENDING REQUEST routed through
   * `booking_reschedule_requests` and the booking stays at its current
   * slot until an admin approves or rejects it.
   */
  allow_direct_reschedule: boolean;
  /**
   * CP-POS-SVC-PERF-001 — store-level policy that controls whether a
   * POS cashier can persist a `bookings` row on a draft order
   * (Guardar) or whether scheduling only becomes legal after payment
   * clears (Cobrar).
   *
   *  - true (default): the POS POSTs /api/store/reservations right
   *    after Guardar so the cashier can book a slot before charging.
   *    Useful for service-heavy stores (salons, clinics, repair
   *    shops) where the cashier books the slot first and collects
   *    payment later.
   *  - false: bookings are only persisted on the Cobrar path. The
   *    draft order survives without a booking until the cashier
   *    charges it; the editor atomic block then attaches the
   *    booking. Useful for stores that want payment guaranteed
   *    before any technician's calendar is locked.
   *
   * Mirrors `ReservationsSettings.allow_bookings_without_payment` in
   * the backend `store-settings.interface.ts`.
   */
  allow_bookings_without_payment: boolean;
}

/**
 * ReservationsSettingsForm
 *
 * Who has the last word when a customer moves an appointment, and whether the
 * cashier can book before charging.
 *
 * Pattern: same as OperationsSettingsForm — receives the settings
 * object as a signal input, mirrors it into an internal FormGroup,
 * and emits the fresh value on `settingsChange` whenever the user
 * toggles the switch. The parent (GeneralSettingsComponent) is
 * responsible for plumbing the value into the persisted settings
 * payload.
 */
@Component({
  selector: 'app-reservations-settings-form',
  standalone: true,
  imports: [ReactiveFormsModule, ToggleComponent, SettingRowComponent],
  host: { class: 'block' },
  templateUrl: './reservations-settings-form.component.html',
})
export class ReservationsSettingsForm {
  readonly settings = input.required<ReservationsSettings>();
  readonly settingsChange = output<ReservationsSettings>();

  /** Signal mirror of the toggle: a FormControl does not re-render the warning. */
  readonly allowDirectReschedule = signal(true);

  /**
   * Internal FormGroup. We seed the toggle with the legacy default
   * (true) so the form is never "undefined" before the parent
   * dispatches the first settings payload. The effect below patches
   * the real value as soon as `settings()` emits.
   */
  form: FormGroup = new FormGroup({
    allow_direct_reschedule: new FormControl<boolean>(true, {
      nonNullable: true,
    }),
    allow_bookings_without_payment: new FormControl<boolean>(true, {
      nonNullable: true,
    }),
  });

  /** Typed accessor for the FormControl. */
  get allowDirectRescheduleControl(): FormControl<boolean> {
    return this.form.get('allow_direct_reschedule') as FormControl<boolean>;
  }
  get allowBookingsWithoutPaymentControl(): FormControl<boolean> {
    return this.form.get('allow_bookings_without_payment') as FormControl<boolean>;
  }

  constructor() {
    // Sync the FormGroup whenever the parent dispatches a new
    // settings payload. emitEvent: false so we don't bounce the
    // value back through settingsChange.
    effect(() => {
      const current = this.settings();
      if (current) {
        this.form.patchValue(current, { emitEvent: false });
        this.allowDirectReschedule.set(
          this.allowDirectRescheduleControl.value === true,
        );
      }
    });
  }

  onFieldChange(): void {
    this.allowDirectReschedule.set(
      this.allowDirectRescheduleControl.value === true,
    );
    if (this.form.valid) {
      this.settingsChange.emit(this.form.value as ReservationsSettings);
    }
  }
}
