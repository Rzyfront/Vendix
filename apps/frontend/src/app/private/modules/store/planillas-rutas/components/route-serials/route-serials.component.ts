import { Component, signal } from '@angular/core';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import {
  DispatchNoteSerialLine,
  DispatchNoteSerialsModalComponent,
} from '../../../dispatch-notes/components/dispatch-note-serials-modal/dispatch-note-serials-modal.component';
import { ConfirmDispatchNoteItemSerialsDto } from '../../../dispatch-notes/interfaces/dispatch-note.interface';

type Retry = (item_serials: ConfirmDispatchNoteItemSerialsDto[]) => void;

/** `details.serial_lines` of `SERIAL_REQUIRED_001`. */
interface MissingSerialLine {
  dispatch_note_item_id: number;
  dispatch_number: string;
  product_id: number;
  product_variant_id: number | null;
  product_name: string;
  location_id: number | null;
  dispatched_quantity: number;
}

/**
 * Asks for the serial numbers a route action is missing. The server says which
 * ones; the capture is the same one the remisión confirm uses.
 */
@Component({
  selector: 'app-route-serials',
  standalone: true,
  imports: [DispatchNoteSerialsModalComponent],
  template: `
    @if (open()) {
      <app-dispatch-note-serials-modal
        [isOpen]="true"
        (isOpenChange)="open.set($event)"
        [items]="lines()"
        hint="Elige los números que salieron con cada remisión. Los demás siguen en bodega."
        (confirmed)="retry?.($event)"
        (cancelled)="cancel?.()"
      ></app-dispatch-note-serials-modal>
    }
  `,
})
export class RouteSerialsComponent {
  readonly open = signal(false);
  readonly lines = signal<DispatchNoteSerialLine[]>([]);
  protected retry?: Retry;
  protected cancel?: () => void;

  /** `false`: the error is about something else and the caller shows it. */
  ask(error: unknown, retry: Retry, cancel?: () => void): boolean {
    const missing = (
      parseApiError(error).details as { serial_lines?: MissingSerialLine[] } | null
    )?.serial_lines;
    if (!missing?.length) return false;
    this.retry = retry;
    this.cancel = cancel;
    this.lines.set(
      missing.map((line) => ({
        ...line,
        product_variant_id: line.product_variant_id ?? undefined,
        location_id: line.location_id ?? undefined,
        product_name: `${line.product_name} · ${line.dispatch_number}`,
      })),
    );
    this.open.set(true);
    return true;
  }
}
