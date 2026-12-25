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

/** `details` of the error: what is missing and what can be picked. */
interface MissingSerialsDetails {
  serial_lines?: MissingSerialLine[];
  available_serials?: {
    id: number;
    serial_number: string;
    product_id: number;
    product_variant_id: number | null;
    location_id: number | null;
  }[];
  /** Line whose chosen serial was rejected. */
  rejected_item_id?: number;
}

const HINT =
  'Elige los números que salieron con cada remisión. Los demás siguen en bodega.';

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
        [initial]="chosen()"
        [hint]="hint()"
        (confirmed)="onConfirmed($event)"
        (cancelled)="cancel?.()"
      ></app-dispatch-note-serials-modal>
    }
  `,
})
export class RouteSerialsComponent {
  readonly open = signal(false);
  readonly lines = signal<DispatchNoteSerialLine[]>([]);
  /** Last answer: if the server rejects it, nobody has to choose it all again. */
  protected readonly chosen = signal<ConfirmDispatchNoteItemSerialsDto[]>([]);
  protected readonly hint = signal(HINT);
  private retry?: Retry;
  protected cancel?: () => void;

  /** `false`: the error is about something else and the caller shows it. */
  ask(error: unknown, retry: Retry, cancel?: () => void): boolean {
    const { details, userMessage } = parseApiError(error);
    const { serial_lines: missing, available_serials: pool, rejected_item_id } =
      (details ?? {}) as MissingSerialsDetails;
    if (!missing?.length) return false;
    if (!rejected_item_id) this.chosen.set([]);
    this.hint.set(rejected_item_id ? userMessage : HINT);
    this.retry = retry;
    this.cancel = cancel;
    this.lines.set(
      missing.map((line) => ({
        ...line,
        product_variant_id: line.product_variant_id ?? undefined,
        location_id: line.location_id ?? undefined,
        product_name: `${line.product_name} · ${line.dispatch_number}`,
        available_serials: pool?.filter(
          (s) =>
            s.product_id === line.product_id &&
            s.product_variant_id === line.product_variant_id &&
            s.location_id === line.location_id,
        ),
      })),
    );
    this.open.set(true);
    return true;
  }

  protected onConfirmed(item_serials: ConfirmDispatchNoteItemSerialsDto[]): void {
    this.chosen.set(item_serials);
    this.retry?.(item_serials);
  }
}
