import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../environments/environment';
import { StreamTicketService } from './stream-ticket.service';
import { AuthFacade } from '../store/auth/auth.facade';

@Injectable({ providedIn: 'root' })
export class NotificationsApiService {
  private http = inject(HttpClient);
  private streamTicket = inject(StreamTicketService);
  private authFacade = inject(AuthFacade);

  /**
   * QUI-658 — the super-admin panel (`VENDIX_ADMIN`) reads the platform feed
   * (`/superadmin/notifications`); every other app keeps the store feed.
   * Resolved per call because the app type changes after login.
   */
  private get baseUrl(): string {
    return this.authFacade.selectedAppType() === 'VENDIX_ADMIN'
      ? `${environment.apiUrl}/superadmin/notifications`
      : `${environment.apiUrl}/store/notifications`;
  }

  getAll(params?: any): Observable<any> {
    return this.http.get(this.baseUrl, { params });
  }

  getUnreadCount(): Observable<any> {
    return this.http.get(`${this.baseUrl}/unread-count`);
  }

  markRead(id: number): Observable<any> {
    return this.http.patch(`${this.baseUrl}/${id}/read`, {});
  }

  markAllRead(): Observable<any> {
    return this.http.patch(`${this.baseUrl}/read-all`, {});
  }

  getSubscriptions(): Observable<any> {
    return this.http.get(`${this.baseUrl}/subscriptions`);
  }

  updateSubscription(data: {
    type: string;
    in_app?: boolean;
    email?: boolean;
  }): Observable<any> {
    return this.http.patch(`${this.baseUrl}/subscriptions`, data);
  }

  getSseUrl(): Promise<string> {
    return this.streamTicket.streamUrl(`${this.baseUrl}/stream`);
  }
}
