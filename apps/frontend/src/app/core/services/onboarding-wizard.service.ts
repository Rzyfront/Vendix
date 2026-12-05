import { Injectable, signal } from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { environment } from '../../../environments/environment';
import type { StoreIndustry } from '../../shared/constants/industry-modules.constant';

export interface WizardStatus {
  user_id: number;
  email_verified: boolean;
  onboarding_completed: boolean;
  has_user_data: boolean;
  has_user_address: boolean;
  has_organization: boolean;
  has_organization_address: boolean;
  has_store: boolean;
  has_store_address: boolean;
  has_app_config: boolean;
  current_step: number;
}

export interface EmailVerificationStatus {
  verified: boolean;
  state: string;
  email: string;
}

export interface SelectAppTypeData {
  app_type: 'STORE_ADMIN' | 'ORG_ADMIN';
  fiscal_scope?: 'STORE' | 'ORGANIZATION';
  notes?: string;
}

export interface SelectAppTypeResponse {
  success: boolean;
  app_type: 'STORE_ADMIN' | 'ORG_ADMIN';
  fiscal_scope?: 'STORE' | 'ORGANIZATION';
  message: string;
}

export interface SetupUserData {
  first_name?: string;
  last_name?: string;
  phone?: string;
  address_line1?: string;
  address_line2?: string;
  city?: string;
  state_province?: string;
  postal_code?: string;
  country_code?: string;
}

/**
 * Optional nested fiscal payload accepted by the onboarding setup endpoints.
 * Every field is optional; the object is only sent when the user fills it in.
 */
export interface OnboardingFiscalData {
  legal_name?: string;
  nit?: string;
  nit_dv?: string;
  nit_type?: string;
  tax_regime?: string;
}

export interface SetupOrganizationData {
  name: string;
  description?: string;
  legal_name?: string;
  email: string;
  phone?: string;
  website?: string;
  tax_id?: string;
  address_line1?: string;
  address_line2?: string;
  city?: string;
  state_province?: string;
  postal_code?: string;
  country_code?: string;
  fiscal_data?: OnboardingFiscalData;
}

export interface SetupStoreData {
  name: string;
  description?: string;
  store_type?: 'physical' | 'online' | 'hybrid';
  /**
   * Store industries (multi-select). Mirrors `stores.industries` on the
   * backend. The wizard always sends at least `['retail']` (the default);
   * the store-setup-step multi-toggle cards let the user add or remove
   * entries before submit.
   */
  /**
   * Derivada del constante compartido. Esta línea declaraba CUATRO industrias
   * —sin `gym`— desde que se añadió la quinta: el picker del onboarding sí la
   * ofrecía y este tipo no la admitía, y nada falló porque el valor viaja como
   * string hasta el DTO del backend. Derivarla cierra el hueco.
   */
  industries?: StoreIndustry[];
  timezone?: string;
  currency?: string;
  address_line1?: string;
  address_line2?: string;
  city?: string;
  state_province?: string;
  postal_code?: string;
  country_code?: string;
  fiscal_data?: OnboardingFiscalData;
}

export interface SetupAppConfigData {
  app_type: 'ORG_ADMIN' | 'STORE_ADMIN';
  primary_color: string;
  secondary_color: string;
  accent_color?: string;
  use_custom_domain: boolean;
  custom_domain?: string;
  subdomain?: string;
}

/** Onboarding del aliado (plan Vendix Factura API; P9 = A). */
export interface SetupApiPartnerData {
  legal_name: string;
  tax_id: string;
  plan_id: number;
  terms_accepted?: boolean;
  terms_version?: number;
}

export interface WizardCompletionResult {
  onboarding_completed: boolean;
  redirect_to: string;
}

@Injectable({
  providedIn: 'root',
})
export class OnboardingWizardService {
  private readonly apiUrl = `${environment.apiUrl}/organization/onboarding-wizard`;

  // Wizard state management (signal-first)
  readonly currentStep = signal<number>(1);
  public currentStep$ = toObservable(this.currentStep);

  readonly wizardData = signal<any>({
    user: {},
    organization: {},
    store: {},
    appConfig: {},
  });
  public wizardData$ = toObservable(this.wizardData);

  private _created_store_slug: string | null = null;
  private _app_type: 'STORE_ADMIN' | 'ORG_ADMIN' | null = null;

  constructor(private http: HttpClient) {}

  /**
   * Get created store slug
   */
  getCreatedStoreSlug(): string | null {
    return this._created_store_slug;
  }

  /**
   * Set created store slug
   */
  setCreatedStoreSlug(slug: string): void {
    this._created_store_slug = slug;
  }

  /**
   * Get app type
   */
  getAppType(): 'STORE_ADMIN' | 'ORG_ADMIN' | null {
    return this._app_type;
  }

  /**
   * Set app type
   */
  setAppType(type: 'STORE_ADMIN' | 'ORG_ADMIN'): void {
    this._app_type = type;
  }

  /**
   * Get wizard status
   */
  getWizardStatus(): Observable<any> {
    return this.http.get(`${this.apiUrl}/status`);
  }

  /**
   * Sync wizard status from backend and update local state
   */
  syncWizardStatus(): Observable<any> {
    return this.http.get(`${this.apiUrl}/status`).pipe(
      tap((response: any) => {
        if (response.success && response.data) {
          // Only update step if it's different to avoid loops
          const backendStep = response.data.current_step;
          const currentStep = this.currentStep();

          if (backendStep !== currentStep) {
            this.currentStep.set(backendStep);
          }
        }
      }),
    );
  }

  /**
   * Check email verification status
   */
  checkEmailVerification(): Observable<any> {
    return this.http.post(`${this.apiUrl}/verify-email-status`, {});
  }

  /**
   * Select application type for the user
   */
  selectAppType(data: SelectAppTypeData): Observable<SelectAppTypeResponse> {
    return this.http
      .post<SelectAppTypeResponse>(`${this.apiUrl}/select-app-type`, data)
      .pipe(
        tap((response: SelectAppTypeResponse) => {
          if (response.success) {
            this._app_type = response.app_type;
            this.updateWizardData('app_type', {
              selected_app_type: response.app_type,
              selected_fiscal_scope: response.fiscal_scope,
              selected_at: new Date().toISOString(),
            });
          }
        }),
      );
  }

  /**
   * Resend verification email
   * Uses authenticated endpoint - no need to pass email in body
   */
  resendVerificationEmail(): Observable<any> {
    return this.http.post(`${this.apiUrl}/resend-verification-email`, {});
  }

  /**
   * Setup user profile and address
   */
  setupUser(data: SetupUserData): Observable<any> {
    return this.http.post(`${this.apiUrl}/setup-user`, data).pipe(
      tap((response: any) => {
        if (response.success) {
          const currentData = this.wizardData();
          this.wizardData.set({
            ...currentData,
            user: data,
          });
          // Auto-advance to next step
          this.nextStep();
        }
      }),
    );
  }

  /**
   * Setup organization
   */
  setupOrganization(data: SetupOrganizationData): Observable<any> {
    return this.http.post(`${this.apiUrl}/setup-organization`, data).pipe(
      tap((response: any) => {
        if (response.success) {
          const currentData = this.wizardData();
          this.wizardData.set({
            ...currentData,
            organization: data,
          });
          // Auto-advance to next step
          this.nextStep();
        }
      }),
    );
  }

  /**
   * Onboarding del aliado: deja la organización como aliado, sin tienda ni
   * prueba. No avanza el paso: es el último y el modal cierra el flujo.
   */
  setupApiPartner(data: SetupApiPartnerData): Observable<any> {
    return this.http.post(`${this.apiUrl}/setup-api-partner`, data);
  }

  /**
   * Setup store
   */
  setupStore(data: SetupStoreData): Observable<any> {
    return this.http.post(`${this.apiUrl}/setup-store`, data).pipe(
      tap((response: any) => {
        if (response.success) {
          const currentData = this.wizardData();
          this.wizardData.set({
            ...currentData,
            store: data,
          });
          // Guardar el slug del store - viene en response.data (que es el store completo)
          const storeSlug = response.data?.slug;
          if (storeSlug) {
            this._created_store_slug = storeSlug;
          }
          this.nextStep();
        }
      }),
    );
  }

  /**
   * Setup app configuration
   */
  setupAppConfig(data: SetupAppConfigData): Observable<any> {
    return this.http.post(`${this.apiUrl}/setup-app-config`, data).pipe(
      tap((response: any) => {
        if (response.success) {
          const currentData = this.wizardData();
          this.wizardData.set({
            ...currentData,
            appConfig: data,
          });
          // Auto-advance to next step
          this.nextStep();
        }
      }),
    );
  }

  /**
   * Complete wizard
   */
  completeWizard(): Observable<any> {
    return this.http.post(`${this.apiUrl}/complete`, {});
  }

  /**
   * Save wizard draft data for a specific step
   */
  saveWizardDraft(step: string, data: any): Observable<any> {
    return this.http.post(`${this.apiUrl}/save-draft`, { step, data });
  }

  /**
   * Get wizard draft data for a specific step
   */
  getWizardDraft(step: string): Observable<any> {
    return this.http.get(`${this.apiUrl}/get-draft/${step}`);
  }

  /**
   * Update current wizard step
   */
  updateWizardStep(step: number): Observable<any> {
    return this.http.post(`${this.apiUrl}/update-step`, { step });
  }

  /**
   * Navigate to specific step
   */
  goToStep(step: number): void {
    this.currentStep.set(step);
  }

  /**
   * Move to next step
   */
  nextStep(): void {
    this.currentStep.update((c) => c + 1);
  }

  /**
   * Move to previous step
   */
  previousStep(): void {
    this.currentStep.update((c) => (c > 1 ? c - 1 : c));
  }

  /**
   * Get current wizard data
   */
  getWizardData(): any {
    return this.wizardData();
  }

  /**
   * Update wizard data for a specific section
   */
  updateWizardData(section: string, data: any): void {
    const currentData = this.wizardData();
    this.wizardData.set({
      ...currentData,
      [section]: data,
    });
  }

  /**
   * Reset wizard state
   */
  resetWizard(): void {
    this.currentStep.set(1);
    this.wizardData.set({
      user: {},
      organization: {},
      store: {},
      appConfig: {},
    });
  }
}
