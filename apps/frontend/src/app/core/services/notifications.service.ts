import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../environments/environment';
import { StreamTicketService } from './stream-ticket.service';

@Injectable({ providedIn: 'root' })
export class NotificationsApiService {
  private http = inject(HttpClient);
  private streamTicket = inject(StreamTicketService);
  private baseUrl = `${environment.apiUrl}/store/notifications`;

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
