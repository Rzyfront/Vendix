import { ChangeDetectionStrategy, Component, computed, inject, input, model, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  IconComponent,
  ImageSourceModalComponent,
  InputComponent,
  SelectorComponent,
  SelectorOption,
  TextareaComponent,
  ToggleComponent,
} from '../../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { ServiceStation, StationRentalRules, StationRules } from '../service-stations.service';
import { stationRentalFrom } from '../station-rental-form/station-rental-form.component';
import { stationRulesFrom } from '../station-rules-form/station-rules-form.component';
import {
  applyTemplate,
  cancelNote,
  chargeOf,
  joiningStation,
  minutesLabel,
  moneyOf,
  offerPreview,
  STATION_BUSINESS_TEMPLATES,
  StationBookingMoney,
  StationBusinessTemplate,
  StationCharge,
  StationOfferForm,
  withCharge,
  withMoney,
} from './station-quick-setup.util';

interface Choice<T> {
  value: T;
  label: string;
  hint: string;
}

/**
 * QUI-1413: the three questions that leave a station ready to book, with the preview of what the customer
 * sees and pays. It edits the same rules and rate the advanced sections show, so both always agree.
 */
@Component({
  selector: 'app-station-quick-setup',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    IconComponent,
    ImageSourceModalComponent,
    InputComponent,
    SelectorComponent,
    TextareaComponent,
    ToggleComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './station-quick-setup.component.html',
  styleUrls: ['../station-form-section.scss', './station-quick-setup.component.scss'],
})
export class StationQuickSetupComponent {
  readonly offer = model.required<StationOfferForm>();
  readonly rental = model.required<StationRentalRules>();
  readonly rules = model.required<StationRules>();
  readonly stationName = input('');
  readonly stationId = input<number | null>(null);
  readonly stations = input<ServiceStation[]>([]);
  /** New station: offers the templates per kind of business. */
  readonly showTemplates = input(false);
  /** The rental tax is added on top of the price. */
  readonly taxIsAdded = input(false);
  /** Services linked by hand with which the station is booked today. */
  readonly bookedWith = input<string[]>([]);
  /** Some hours have another price. */
  readonly variesByWindow = input(false);
  readonly templatePicked = output<StationBusinessTemplate>();

  private readonly currency = inject(CurrencyFormatService);

  readonly templates = STATION_BUSINESS_TEMPLATES;
  readonly template = signal<StationBusinessTemplate | null>(null);
  readonly photoModalOpen = signal(false);
  protected readonly minutesLabel = minutesLabel;

  readonly arrivalChoices: Choice<boolean>[] = [
    { value: true, label: 'Se reserva', hint: 'También puedes recibir a quien llegue sin reserva.' },
    { value: false, label: 'Llegan sin reserva', hint: 'Solo se abre cuando el cliente ya está aquí.' },
  ];
  readonly chargeChoices: Choice<StationCharge>[] = [
    { value: 'time', label: 'Por tiempo', hint: 'Ej. $20.000 por cada hora.' },
    { value: 'fixed', label: 'Un valor fijo', hint: 'Ej. $600.000 por el día, sin importar las horas.' },
    { value: 'none', label: 'No se cobra', hint: 'El cliente paga solo lo que consume o el servicio que pide.' },
  ];
  readonly moneyChoices = computed<Choice<StationBookingMoney>[]>(() =>
    this.charge() === 'none'
      ? [
          { value: 'none', label: 'Sin costo de reserva', hint: 'Reserva sin pagar nada.' },
          { value: 'consumable', label: 'Anticipo consumible', hint: 'Ej. paga $200.000 y los gasta en lo que pida.' },
        ]
      : [
          { value: 'none', label: 'Sin costo de reserva', hint: this.bookedByHand() ? 'No pide anticipo.' : 'Reserva gratis y paga al llegar.' },
          { value: 'partial', label: 'Reserva con un abono', hint: 'Paga una parte y se descuenta del alquiler.' },
          { value: 'full', label: 'Reserva con pago completo', hint: 'Paga todo el alquiler al reservar.' },
        ],
  );
  readonly timeBlockOptions = computed<SelectorOption[]>(() => {
    const current = this.rental().rental_block_minutes;
    const minutes = [30, 60, 1440];
    if (current && !minutes.includes(current)) minutes.push(current);
    return minutes.map((value) => ({ value, label: value === 1440 ? 'Cada día' : `Cada ${minutesLabel(value)}` }));
  });
  readonly partialOptions: SelectorOption[] = [
    { value: 'percent', label: 'Un porcentaje' },
    { value: 'amount', label: 'Un valor en pesos' },
  ];

  /** Unanswered, but booked today with other services: its charge and its deposit are in use and stay visible. */
  readonly bookedByHand = computed(() => this.offer().enabled === null && this.bookedWith().length > 0);
  readonly charge = computed(() => chargeOf(this.rental()));
  readonly money = computed(() => moneyOf(this.rental(), this.rules()));
  /** A deposit set in the advanced options also acts as the minimum: here it is only shown, never rewritten alone. */
  readonly partialFromDeposit = computed(() => this.money() === 'partial' && this.rental().booking_prepay_mode !== 'partial');
  readonly partialBasis = signal<'percent' | 'amount' | null>(null);
  readonly partialMode = computed(() => this.partialBasis() ?? (this.rental().booking_prepay_amount != null ? 'amount' : 'percent'));
  readonly preview = computed(() => offerPreview(this.offer(), this.rental(), this.rules()));
  readonly cancelText = computed(() => cancelNote(this.preview(), this.rules(), (value) => this.formatMoney(value)));
  /** Joining another group: its price and conditions are taken as they are and cannot be written here. */
  readonly joining = computed(() => joiningStation(this.offer(), this.stationId(), this.stations()));
  /** Answers written before choosing an equal station; they come back if the person changes their mind. */
  private readonly beforeJoin = signal<{ offer: StationOfferForm; rental: StationRentalRules; rules: StationRules } | null>(null);

  /** One option per group: every station of a group is the same choice. */
  readonly equalOptions = computed<SelectorOption[]>(() => {
    const seen = new Set<number>();
    const options: SelectorOption[] = [{ value: 0, label: 'No, es la única' }];
    for (const station of this.stations()) {
      const service = station.booking_service;
      if (station.id === this.stationId() || !service?.enabled || seen.has(service.product_id)) continue;
      seen.add(service.product_id);
      const names = [station, ...service.group_stations].filter((item) => item.id !== this.stationId()).map((item) => item.name);
      options.push({ value: station.id, label: `Sí, igual a ${names.join(', ')}` });
    }
    return options;
  });
  /** Value of the option that stands for the chosen group (any of its stations is a valid answer). */
  readonly equalValue = computed(() => {
    const chosen = this.offer().joinStationId;
    if (chosen === null) return 0;
    const productId = this.stations().find((station) => station.id === chosen)?.booking_service?.product_id;
    const match = this.equalOptions().find(
      (option) => this.stations().find((station) => station.id === option.value)?.booking_service?.product_id === productId,
    );
    return Number(match?.value ?? chosen);
  });
  readonly equalStation = computed(() => this.stations().find((station) => station.id === this.offer().joinStationId) ?? null);
  readonly shownName = computed(
    () => this.offer().name.trim() || this.equalStation()?.booking_service?.name || this.stationName().trim() || 'Tu estación',
  );
  readonly shownImage = computed(() => this.offer().imageUrl ?? (this.offer().imageChanged ? null : (this.equalStation()?.booking_service?.image_url ?? null)));

  formatMoney(value: number): string {
    return this.currency.format(value);
  }

  patchOffer(change: Partial<StationOfferForm>): void {
    this.offer.update((current) => ({ ...current, ...change }));
  }

  /** Without bookings there is no group to join: the station gets its own answers back. */
  setArrival(enabled: boolean): void {
    if (!enabled && this.joining()) this.setEqual(0);
    this.patchOffer({ enabled });
  }

  pickTemplate(template: StationBusinessTemplate): void {
    if (this.joining()) this.setEqual(0);
    const next = applyTemplate(template, this.offer(), { rental: this.rental(), rules: this.rules() });
    this.template.set(template);
    this.partialBasis.set(null);
    this.offer.set(next.offer);
    this.rental.set(next.rental);
    this.rules.set(next.rules);
    this.templatePicked.emit(template);
  }

  setCharge(charge: StationCharge): void {
    const next = withCharge({ rental: this.rental(), rules: this.rules() }, charge, this.offer().durationMinutes);
    this.rental.set(next.rental);
    this.rules.set(next.rules);
  }

  setMoney(money: StationBookingMoney): void {
    const next = withMoney({ rental: this.rental(), rules: this.rules() }, money);
    this.partialBasis.set(null);
    this.rental.set(next.rental);
    this.rules.set(next.rules);
  }

  setPrice(raw: unknown): void {
    this.rental.update((current) => ({ ...current, rental_block_price: this.toNumber(raw) }));
  }

  setBlock(raw: unknown): void {
    const minutes = Number(raw);
    if (!(minutes > 0)) return;
    this.rental.update((current) => ({ ...current, rental_block_minutes: minutes, rental_block_unit: minutes % 1440 === 0 ? 'day' : minutes % 60 === 0 ? 'hour' : 'minute' }));
  }

  /** A fixed price covers the whole booking, so its block follows the length. */
  setDuration(raw: unknown): void {
    const value = this.toNumber(raw);
    const minutes = value && value >= 1 ? Math.floor(value) : null;
    this.patchOffer({ durationMinutes: minutes });
    if (minutes && this.charge() === 'fixed' && !this.joining()) this.setBlock(Math.min(minutes, 1440));
  }

  setPartialBasis(basis: 'percent' | 'amount'): void {
    this.partialBasis.set(basis);
    this.rental.update((current) => ({
      ...current,
      booking_prepay_percent: basis === 'percent' ? (current.booking_prepay_percent ?? 50) : null,
      booking_prepay_amount: null,
    }));
  }

  setPartial(raw: unknown): void {
    const value = this.toNumber(raw);
    const percent = this.partialMode() === 'percent';
    this.rental.update((current) => ({
      ...current,
      booking_prepay_percent: percent ? value : null,
      booking_prepay_amount: percent ? null : value,
    }));
  }

  setConsumable(raw: unknown): void {
    this.rules.update((current) => ({ ...current, deposit_amount: this.toNumber(raw) }));
  }

  /** Joining a group brings its price and rules, read-only until it is saved; the backend copies them too. */
  setEqual(raw: unknown): void {
    const station = this.stations().find((item) => item.id === Number(raw)) ?? null;
    const previous = this.beforeJoin();
    if (!station && this.joining() && previous) {
      this.offer.set({ ...previous.offer, joinStationId: null });
      this.rental.set(previous.rental);
      this.rules.set(previous.rules);
      this.beforeJoin.set(null);
      return;
    }
    if (!station) {
      this.patchOffer({ joinStationId: null, name: '' });
      return;
    }
    if (!this.joining()) this.beforeJoin.set({ offer: this.offer(), rental: this.rental(), rules: this.rules() });
    const service = station.booking_service;
    this.partialBasis.set(null);
    this.rental.set(stationRentalFrom(station));
    this.rules.set(stationRulesFrom(station));
    this.patchOffer({
      joinStationId: station.id,
      name: service?.name ?? '',
      description: service?.description ?? '',
      imageUrl: service?.image_url ?? null,
      imageChanged: false,
      durationMinutes: service?.duration_minutes ?? null,
      online: service?.online ?? true,
    });
  }

  setPhoto(images: string[]): void {
    if (images[0]) this.patchOffer({ imageUrl: images[0], imageChanged: true });
  }

  removePhoto(): void {
    this.patchOffer({ imageUrl: null, imageChanged: true });
  }

  private toNumber(raw: unknown): number | null {
    if (raw === null || raw === undefined || raw === '') return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }
}
