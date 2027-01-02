import { ChangeDetectionStrategy, Component, DestroyRef, inject } from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { RouterLink } from '@angular/router';
import { Meta, Title } from '@angular/platform-browser';
import { applyMarketingPageMetadata, MarketingPageMetadata } from '../marketing-page-metadata';
import { vendixWhatsappUrl } from '../vendix-whatsapp';

/** Ruta de la página piloto (sin indexar; no va en el sitemap). */
export const WORKSHOP_PILOT_PATH = 'sectores/talleres-mecanicos';

/** Interés en el piloto: abre WhatsApp con el mensaje listo, sin formulario ni datos en la página. */
export const WORKSHOP_PILOT_WHATSAPP_URL = vendixWhatsappUrl(
  'Hola, quiero participar en el piloto de Vendix para talleres.',
);

export const WORKSHOP_PILOT_METADATA: MarketingPageMetadata = {
  title: 'Vendix para talleres mecánicos: programa piloto',
  description:
    'Estamos diseñando Vendix para talleres de motos, autos, celulares y otros equipos con talleres reales. Súmate al programa piloto.',
  robots: 'noindex, follow',
  canonicalPath: `/${WORKSHOP_PILOT_PATH}`,
};

/**
 * SEO-OPS-33: página de roadmap y piloto para talleres (propuesta del 22-oct, §6:
 * entregas/OPS-33-vertical-taller-2026-10-22.md). El módulo de taller no existe todavía:
 * la página no lo presenta como producto, no tiene fecha de lanzamiento, ni registro, ni
 * prueba. El interés va por WhatsApp (decisión de Rafa del 23-dic para las demos) y no se
 * mezcla con los leads de venta. Sin indexar hasta tener el módulo (Adel, 29-dic).
 */
@Component({
  selector: 'app-workshop-pilot-page',
  standalone: true,
  imports: [RouterLink],
  templateUrl: './workshop-pilot-page.component.html',
  styleUrls: ['../landing/guides/sector-guide.component.scss', './workshop-pilot-page.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorkshopPilotPageComponent {
  private readonly restoreMarketingMetadata = applyMarketingPageMetadata(
    inject(DOCUMENT),
    inject(Title),
    inject(Meta),
    WORKSHOP_PILOT_METADATA,
  );
  private readonly marketingMetadataCleanup = inject(DestroyRef).onDestroy(
    this.restoreMarketingMetadata,
  );

  readonly whatsappUrl = WORKSHOP_PILOT_WHATSAPP_URL;

  readonly designing: readonly string[] = [
    'Recepción del vehículo o del equipo, con lo que el cliente reporta.',
    'Diagnóstico y cotización, y la aprobación del cliente.',
    'Reparación, con los repuestos que se usan.',
    'Entrega y garantía.',
  ];

  readonly steps: readonly string[] = [
    'Nos escribes por WhatsApp y nos cuentas qué tipo de taller tienes.',
    'Conversamos contigo sobre cómo trabajas hoy: qué anotas, cómo cotizas y cómo entregas.',
    'Cuando abramos cupos del piloto, te contactamos.',
  ];

  readonly questions: readonly string[] = [
    'Qué tipo de taller tienes: motos, autos, celulares u otros equipos.',
    'Cuántas reparaciones haces al mes, más o menos.',
    'Cómo lo llevas hoy: papel, Excel, WhatsApp u otro programa.',
    'Si también vendes repuestos o accesorios.',
  ];
}
