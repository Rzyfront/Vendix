import type { HospitalitySettings } from '../../../../../core/models/store-settings.interface';

/** Same defaults as the backend (`default-store-settings.ts`) for a store that never saved them. */
export const DEFAULT_HOSPITALITY: HospitalitySettings = {
  check_in_time: '15:00',
  check_out_time: '12:00',
  no_show_time: '06:00',
  night_audit_time: '02:00',
  rnt_number: '',
  rnt_renewal_reminder: true,
  tra_enabled: true,
  sire_enabled: true,
  sire_overdue_hours: 24,
  fontur_rate_per_mil: 2.5,
  default_overbooking_allowance: 0,
  room_charge_origin: 'Restaurante',
  folio_invoice_verification: true,
  booking_hold_minutes: 15,
  payment_resubmit_minutes: 120,
  ical_import_interval_minutes: 15,
  guest_email_confirmation: true,
  guest_email_pre_arrival: true,
  guest_email_pre_arrival_hours: 48,
  guest_email_post_stay: true,
  guest_email_post_stay_review: true,
};
