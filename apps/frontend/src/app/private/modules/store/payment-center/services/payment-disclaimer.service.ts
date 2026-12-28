import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { firstValueFrom, map, Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';

/** QUI-1464 · The text always comes from the server: it is never copied in the frontend. */
export interface PaymentDisclaimer {
  version: number;
  title: string;
  body: string;
  /** One short line for next to the score. */
  short: string;
  terms_path: string;
  /** First acceptance of this version in the store. */
  acceptance: { accepted_at: string; accepted_by: string | null } | null;
  /** The automatic validation is on, but paused until someone accepts this version. */
  pending: boolean;
}

@Injectable({ providedIn: 'root' })
export class PaymentDisclaimerService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/payment-center/assistant/disclaimer`;
  private loading: Promise<PaymentDisclaimer | null> | null = null;

  readonly current = signal<PaymentDisclaimer | null>(null);

  /** What is already loaded, or reads it. `null` when it cannot be read. */
  async ensure(): Promise<PaymentDisclaimer | null> {
    return this.current() ?? this.load();
  }

  /** Reads it again: the acceptance depends on the store and may have changed. */
  load(): Promise<PaymentDisclaimer | null> {
    this.loading ??= this.store(this.http.get<{ data: PaymentDisclaimer }>(this.base))
      .catch(() => null)
      .finally(() => (this.loading = null));
    return this.loading;
  }

  accept(version: number): Promise<PaymentDisclaimer> {
    return this.store(this.http.post<{ data: PaymentDisclaimer }>(`${this.base}/accept`, { version }));
  }

  private async store(request: Observable<{ data: PaymentDisclaimer }>): Promise<PaymentDisclaimer> {
    const disclaimer = await firstValueFrom(request.pipe(map((r) => r.data)));
    this.current.set(disclaimer);
    return disclaimer;
  }
}
