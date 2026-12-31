import { Component, ElementRef, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { firstValueFrom } from 'rxjs';

import { parseApiError } from '../../../../core/utils/parse-api-error';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SettingToggleComponent,
  ToastService,
} from '../../../../shared/components/index';
import { AforoQrScannerComponent } from '../memberships/access/components/aforo-qr-scanner/aforo-qr-scanner.component';
import type { LoyaltyCounterCard, LoyaltyNewCard, LoyaltySaleCustomer } from './loyalty-counter.model';
import { LoyaltyCounterService } from './loyalty-counter.service';
import { isCardPhone, isLoyaltyCardCode } from './loyalty-counter.util';

type Step = 'scan' | 'enroll' | 'confirm' | 'link';

const FOCUS_MS = 100;

const TITLES: Record<Step, string> = {
  scan: 'Tarjeta de fidelidad',
  enroll: 'Dar tarjeta de fidelidad',
  confirm: 'Confirmar la tarjeta',
  link: 'Tarjeta activada',
};

/**
 * QUI-1492 — escanear, dar y confirmar la tarjeta con el cliente presente, en la caja y
 * en la mesa. Avisa a quién hay que elegir con `picked`; la venta la cambia la pantalla.
 */
@Component({
  selector: 'app-loyalty-card-window',
  standalone: true,
  imports: [
    AforoQrScannerComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    ReactiveFormsModule,
    SettingToggleComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      [title]="title()"
      size="sm"
      [escapeSuspended]="cameraOpen()"
      (isOpenChange)="$event || close()"
      (closed)="close()"
    >
      @if (isOpen()) {
        @switch (step()) {
          @case ('scan') {
            <form class="space-y-3" (submit)="$event.preventDefault(); readTyped()">
              <p class="text-sm text-text-secondary">Lee el QR de la tarjeta con la pistola o con la cámara.</p>
              <app-input #codeField label="Código de la tarjeta" placeholder="VXF…" [formControl]="code" [error]="error()" />
              <div class="flex flex-wrap gap-2">
                <app-button type="submit" size="lg" [loading]="working()" [disabled]="working()">Buscar</app-button>
                <app-button variant="outline" size="lg" [disabled]="working()" (clicked)="cameraOpen.set(true)">
                  <app-icon slot="icon" name="camera" [size]="16"></app-icon>
                  Usar la cámara
                </app-button>
              </div>
              @if (loyalty.offer() && loyalty.canEnroll()) {
                <div class="border-t border-border pt-3">
                  <app-button variant="outline" size="lg" [fullWidth]="true" [disabled]="working()" (clicked)="startEnroll()">
                    <app-icon slot="icon" name="gift" [size]="16"></app-icon>
                    Dar una tarjeta nueva
                  </app-button>
                </div>
              }
            </form>
          }
          @case ('enroll') {
            <form class="space-y-3" [formGroup]="person" (submit)="$event.preventDefault(); enroll()">
              <app-input label="Nombre" formControlName="first_name" [required]="true" />
              <app-input label="Apellido" formControlName="last_name" />
              <app-input
                label="Celular"
                type="tel"
                formControlName="phone"
                [required]="true"
                [readonly]="phoneLocked()"
                [helperText]="phoneHelp()"
              />
              <div class="space-y-1 rounded-xl border border-border p-3 text-xs text-text-secondary">
                <p class="font-semibold text-text-primary">Léele esto al cliente</p>
                @for (line of loyalty.offer()?.terms ?? []; track $index) {
                  <p>{{ line }}</p>
                }
                @if (loyalty.offer()?.program_terms; as terms) {
                  <p class="whitespace-pre-line">{{ terms }}</p>
                }
              </div>
              <app-setting-toggle
                formControlName="marketing_opt_in"
                label="Quiere recibir promociones"
                description="Solo si el cliente lo acepta. La tarjeta funciona igual."
              />
              @if (error()) {
                <p class="text-sm text-error" role="alert">{{ error() }}</p>
              }
              <div class="flex justify-end gap-2">
                <app-button variant="outline" size="lg" [disabled]="working()" (clicked)="go('scan')">Volver</app-button>
                <app-button type="submit" size="lg" [loading]="working()" [disabled]="working()">Activar tarjeta</app-button>
              </div>
            </form>
          }
          @case ('confirm') {
            <div class="space-y-3">
              @if (loyalty.canRedeem()) {
                <p class="text-sm text-text-primary">
                  {{ question() }}
                </p>
                @if (options().length > 1) {
                  <div class="space-y-2" role="radiogroup" aria-label="De quién es la tarjeta">
                    @for (option of options(); track option.id) {
                      <button
                        type="button"
                        role="radio"
                        class="flex min-h-[44px] w-full items-center gap-2 rounded-xl border px-3 text-left text-sm"
                        [class]="chosen() === option.id ? 'border-primary/25 bg-primary/10 font-semibold' : 'border-border'"
                        [attr.aria-checked]="chosen() === option.id"
                        (click)="chosen.set(option.id)"
                      >{{ option.name }}</button>
                    }
                  </div>
                }
              } @else {
                <p class="text-sm text-text-primary">
                  Esta tarjeta todavía no se ha confirmado. Pídele a alguien con permiso para usar premios que la confirme.
                </p>
              }
              @if (error()) {
                <p class="text-sm text-error" role="alert">{{ error() }}</p>
              }
              <div class="flex justify-end gap-2">
                <app-button variant="outline" size="lg" [disabled]="working()" (clicked)="close()">
                  {{ loyalty.canRedeem() ? 'No es suya' : 'Cerrar' }}
                </app-button>
                @if (loyalty.canRedeem()) {
                  <app-button size="lg" [loading]="working()" [disabled]="working() || !chosen()" (clicked)="confirm()">
                    Sí, es su tarjeta
                  </app-button>
                }
              </div>
            </div>
          }
          @case ('link') {
            <div class="space-y-3 text-center">
              @if (link(); as share) {
                <p class="text-sm text-text-secondary">El cliente la abre leyendo este QR con su celular.</p>
                <img class="mx-auto h-48 w-48" [src]="share.qr" alt="QR para abrir la tarjeta de fidelidad" />
              } @else {
                <p class="text-sm text-text-secondary">Ya suma sellos con su nombre en cada compra.</p>
              }
              <app-button size="lg" [fullWidth]="true" (clicked)="close()">Listo</app-button>
            </div>
          }
        }
      }
    </app-modal>
    <app-aforo-qr-scanner [isOpen]="cameraOpen()" (scanned)="onCamera($event)" (closed)="cameraOpen.set(false)" />
  `,
})
export class LoyaltyCardWindowComponent {
  protected readonly loyalty = inject(LoyaltyCounterService);
  private readonly toast = inject(ToastService);

  /** El cliente que ya está en la venta: a él se le da la tarjeta. */
  readonly customer = input<LoyaltySaleCustomer | null>(null);
  readonly picked = output<number>();

  protected readonly isOpen = signal(false);
  protected readonly step = signal<Step>('scan');
  protected readonly cameraOpen = signal(false);
  protected readonly working = signal(false);
  protected readonly error = signal('');
  protected readonly card = signal<LoyaltyCounterCard | null>(null);
  protected readonly link = signal<LoyaltyNewCard['link']>(null);
  protected readonly chosen = signal<number | null>(null);
  protected readonly phoneLocked = signal(false);
  protected readonly phoneHelp = signal('');
  protected readonly title = computed(() => TITLES[this.step()]);
  protected readonly options = computed(() => {
    const card = this.card();
    return card ? (card.candidates.length ? card.candidates : [card.customer]) : [];
  });

  protected readonly question = computed(() => {
    if (this.options().length > 1) return 'Varios clientes tienen ese celular. Pregunta de quién es la tarjeta.';
    const holder = this.card()?.holder_name;
    const named = holder ? `, a nombre de «${holder}»` : '';
    return `Esta tarjeta se activó con el celular de ${this.options()[0]?.name ?? 'un cliente'}${named}. Confirma con el cliente que es suya.`;
  });

  protected readonly code = new FormControl('', { nonNullable: true });
  protected readonly person = new FormGroup({
    first_name: new FormControl('', { nonNullable: true, validators: [Validators.required, Validators.maxLength(60)] }),
    last_name: new FormControl('', { nonNullable: true, validators: [Validators.maxLength(60)] }),
    phone: new FormControl('', { nonNullable: true, validators: [Validators.required, Validators.maxLength(25)] }),
    marketing_opt_in: new FormControl(false, { nonNullable: true }),
  });

  private readonly codeField = viewChild('codeField', { read: ElementRef });
  private reading = '';

  open(): void {
    this.go('scan');
    this.code.reset();
    this.isOpen.set(true);
    // La pistola escribe en este campo. En pantallas táctiles no: abriría el teclado.
    if (matchMedia('(pointer: fine)').matches) {
      setTimeout(() => this.codeField()?.nativeElement.querySelector('input')?.focus(), FOCUS_MS);
    }
  }

  /** Lo que leyó la pistola o la cámara. La ventana solo se abre si hay algo que preguntar. */
  async read(typed: string): Promise<void> {
    const code = typed.trim().toUpperCase();
    // La pistola y el campo enfocado pueden entregar la misma lectura dos veces.
    if (this.reading === code) return;
    this.reading = code;
    this.link.set(null);
    try {
      await this.run(async () => this.settle(await firstValueFrom(this.loyalty.scan(code))));
    } finally {
      this.reading = '';
    }
  }

  protected readTyped(): void {
    const code = this.code.value;
    if (!isLoyaltyCardCode(code)) {
      this.error.set('Ese código no es de una tarjeta de fidelidad.');
      return;
    }
    void this.read(code);
  }

  protected onCamera(code: string): void {
    this.cameraOpen.set(false);
    this.code.setValue(code);
    this.readTyped();
  }

  protected startEnroll(): void {
    const customer = this.customer();
    const [first_name = '', ...rest] = (customer?.name ?? '').split(' ');
    this.person.reset({ first_name, last_name: rest.join(' '), phone: customer?.phone ?? '' });
    const saved = !!customer?.phone?.trim();
    // Un fijo o un número incompleto no sirve para la tarjeta: se puede escribir otro.
    const locked = saved && isCardPhone(customer?.phone);
    this.phoneLocked.set(locked);
    this.phoneHelp.set(
      locked
        ? 'Es el celular guardado del cliente.'
        : saved
          ? 'El teléfono guardado no es un celular. Escribe el celular; la ficha del cliente no cambia.'
          : '',
    );
    this.go('enroll');
  }

  protected async enroll(): Promise<void> {
    const offer = this.loyalty.offer();
    const { first_name, last_name, phone, marketing_opt_in } = this.person.getRawValue();
    if (!offer || this.person.invalid || !first_name.trim() || !phone.trim()) {
      this.error.set('Escribe el nombre y el celular.');
      return;
    }
    await this.run(
      async () => {
        const card = await firstValueFrom(
          this.loyalty.enroll({
            first_name,
            last_name: last_name.trim() || undefined,
            phone,
            marketing_opt_in,
            terms_version: offer.terms_version,
            customer_id: this.customer()?.id,
          }),
        );
        this.link.set(card.link);
        await this.settle(card, true);
      },
      (code) => {
        // Las condiciones cambiaron: se muestran las nuevas para leerlas otra vez.
        if (code === 'LOYALTY_TERMS_CHANGED') this.loyalty.load(true);
      },
    );
  }

  protected async confirm(): Promise<void> {
    const card = this.card();
    const customer_id = this.chosen();
    if (!card || !customer_id) return;
    await this.run(async () => {
      const confirmed = await firstValueFrom(this.loyalty.confirm(card.card_id, customer_id));
      this.finish(confirmed.customer_id, card.code, !!this.link());
    });
  }

  protected go(step: Step): void {
    this.error.set('');
    this.link.set(null);
    this.step.set(step);
  }

  protected close(): void {
    this.cameraOpen.set(false);
    this.isOpen.set(false);
  }

  /** Elige al cliente o pregunta de quién es. */
  private async settle(card: LoyaltyCounterCard, is_new = false): Promise<void> {
    if (card.link_status === 'confirmed') {
      this.finish(card.customer.id, card.code, is_new);
      return;
    }
    // La abrió su dueño y nadie más tiene ese celular: mostrarla aquí la confirma.
    if (card.link_status === 'new' && card.candidates.length < 2) {
      if (this.loyalty.canRedeem()) await firstValueFrom(this.loyalty.confirm(card.card_id));
      this.finish(card.customer.id, card.code, is_new);
      return;
    }
    this.card.set(card);
    this.chosen.set(card.candidates.length > 1 ? null : card.customer.id);
    this.error.set('');
    this.step.set('confirm');
    this.isOpen.set(true);
  }

  private finish(customer_id: number, code: string, is_new: boolean): void {
    this.loyalty.remember(customer_id, code);
    this.picked.emit(customer_id);
    if (is_new) this.step.set('link');
    else this.close();
  }

  private async run(action: () => Promise<void>, failed?: (code: string | null) => void): Promise<void> {
    this.working.set(true);
    this.error.set('');
    try {
      await action();
    } catch (error) {
      const { userMessage, errorCode } = parseApiError(error);
      if (this.isOpen()) this.error.set(userMessage);
      else this.toast.error(userMessage);
      failed?.(errorCode);
    } finally {
      this.working.set(false);
    }
  }
}
