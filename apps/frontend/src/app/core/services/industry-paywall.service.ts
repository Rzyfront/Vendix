import { Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import {
  INDUSTRY_METADATA,
  StoreIndustry,
} from '../../shared/constants/industry-modules.constant';
import {
  MODULE_INDUSTRIES,
  type ModuleIndustry,
} from '../../shared/constants/module-industries';

/** Where the store industries are edited (Configuración → General → Negocio). */
export const INDUSTRY_SETTINGS_ROUTE = '/admin/settings/general/negocio';

/**
 * Industry paywall (flujos-documental S6): opened by the route guard when an
 * always-enforced module (`flows`, `documents`) is closed by the store
 * industries. Unlike the plan paywall it is not throttled per session: the
 * module is simply not available and every attempt explains why.
 */
@Injectable({ providedIn: 'root' })
export class IndustryPaywallService {
  private readonly router = inject(Router);

  /** Key that triggered the paywall, or `null` when closed. */
  readonly key = signal<string | null>(null);
  readonly isOpen = computed(() => this.key() !== null);

  /**
   * QUI-1001 — el texto sale de la key que abrió el paywall, no de un literal.
   * Antes decía siempre "Flujos y Documentos son para empresas de
   * administración", también cuando lo que estaba bloqueado era Adiciones,
   * Pedidos programados, Producción o KDS (módulos de restaurante).
   */
  readonly title = computed(() => {
    const rule = this.rule();
    if (!rule?.length) return 'Módulo no disponible en tu industria';
    const labels = this.labels(rule);
    return labels.length > 1
      ? `Módulo solo para tiendas de ${this.joinLabels(labels)}`
      : `Módulo solo para tiendas de ${labels[0]}`;
  });

  readonly body = computed(() => {
    const rule = this.rule();
    if (!rule?.length) return 'No disponible en tu industria.';
    const labels = this.labels(rule);
    return labels.length > 1
      ? `Este módulo aplica solo a tiendas de ${this.joinLabels(labels)}. Activa una de esas industrias en la configuración de tu tienda para usarlo.`
      : `Este módulo aplica solo a tiendas de ${labels[0]}. Activa la industria ${labels[0]} en la configuración de tu tienda para usarlo.`;
  });

  /** Regla de industria de la key bloqueada ('all' y desconocidas → null). */
  private rule(): readonly ModuleIndustry[] | null {
    const key = this.key();
    if (!key) return null;
    const value = MODULE_INDUSTRIES[key];
    return value === undefined || value === 'all' ? null : value;
  }

  private labels(rule: readonly ModuleIndustry[]): string[] {
    return rule.map(
      (industry) =>
        (INDUSTRY_METADATA[industry as StoreIndustry]?.label ?? industry).toLowerCase(),
    );
  }

  private joinLabels(labels: string[]): string {
    const last = labels[labels.length - 1];
    const glue = /^h?o/i.test(last) ? 'u' : 'o';
    return `${labels.slice(0, -1).join(', ')} ${glue} ${last}`;
  }

  show(key: string): void {
    this.key.set(key);
  }

  close(): void {
    this.key.set(null);
  }

  goToSettings(): void {
    this.close();
    this.router.navigateByUrl(INDUSTRY_SETTINGS_ROUTE);
  }
}
