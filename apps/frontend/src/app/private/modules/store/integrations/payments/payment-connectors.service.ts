import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { type Observable, map } from 'rxjs';

import { environment } from '../../../../../../environments/environment';

export interface GatewayField {
  key: string;
  label: string;
  secret: boolean;
  placeholder: string;
  help: string;
}

export interface GatewayEnvironment {
  value: string;
  label: string;
  kind: 'test' | 'production';
}

/** QUI-1405 · A gateway of Conectores › Pagos. The API describes its fields. */
export interface PaymentConnector {
  gateway: string;
  label: string;
  description: string;
  status: 'connected' | 'problem' | 'disconnected';
  problem: string | null;
  environment: GatewayEnvironment | null;
  checked_at: string | null;
  method_enabled: boolean;
  /** Disconnected with payments or refunds on their way: until when its keys stay, at least. */
  keys_deleted_at: string | null;
  /** What is saved, with the secrets masked. */
  values: Record<string, string>;
  fields: GatewayField[];
  /** Another value in this field is another account: no saved secret works for it. */
  account_key: string;
  environments: GatewayEnvironment[];
  webhook_path: string | null;
  webhook_help: string | null;
}

export interface DisconnectImpact {
  method_enabled: boolean;
  pending_payments: { count: number; amount: number };
  /** The gateway has not confirmed them yet. */
  open_refunds: number;
  active_payment_links: number;
}

export interface GatewayTestResult {
  ok: boolean;
  message: string;
  connector: PaymentConnector;
}

@Injectable({ providedIn: 'root' })
export class PaymentConnectorsService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/payment-connectors`;

  list(): Observable<PaymentConnector[]> {
    return this.data(this.http.get<{ data: PaymentConnector[] }>(this.url));
  }

  connect(gateway: string, config: Record<string, string>): Observable<PaymentConnector> {
    return this.data(
      this.http.post<{ data: PaymentConnector }>(`${this.url}/${gateway}`, { config }),
    );
  }

  /** Without `config`, it tests the saved keys. */
  test(gateway: string, config?: Record<string, string>): Observable<GatewayTestResult> {
    return this.data(
      this.http.post<{ data: GatewayTestResult }>(
        `${this.url}/${gateway}/test`,
        config ? { config } : {},
      ),
    );
  }

  disconnectImpact(gateway: string): Observable<DisconnectImpact> {
    return this.data(
      this.http.get<{ data: DisconnectImpact }>(`${this.url}/${gateway}/disconnect-impact`),
    );
  }

  disconnect(gateway: string): Observable<PaymentConnector> {
    return this.data(this.http.delete<{ data: PaymentConnector }>(`${this.url}/${gateway}`));
  }

  private data<T>(response: Observable<{ data: T }>): Observable<T> {
    return response.pipe(map((res) => res.data));
  }
}
