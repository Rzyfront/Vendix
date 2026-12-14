import { signal } from '@angular/core';
import { MARKETING_CONSENT_DEFAULT } from '../constants/marketing-consent.constants';

/**
 * A permission toggle that remembers whether the person changed it. Only a
 * changed toggle is sent (`payload()`): an untouched one leaves the saved
 * value as is, so an unsubscribed customer is never opted back in by a
 * pre-checked box.
 */
export class ConsentToggle {
  readonly value = signal(MARKETING_CONSENT_DEFAULT);
  readonly touched = signal(false);

  /** The person flipped the toggle. */
  set(value: boolean): void {
    this.value.set(value);
    this.touched.set(true);
  }

  /** Shows a saved (or default) value without counting it as an answer. */
  reset(value: boolean = MARKETING_CONSENT_DEFAULT): void {
    this.value.set(value);
    this.touched.set(false);
  }

  /** The answer to send, or `undefined` when the person did not change it. */
  payload(): boolean | undefined {
    return this.touched() ? this.value() : undefined;
  }
}
