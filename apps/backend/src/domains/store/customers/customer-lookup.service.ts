import { Injectable } from '@nestjs/common';
import { CustomersService } from './customers.service';

export interface CustomerLookupResult {
  customer: any;
  needs_store_link: boolean;
  linked: boolean;
}

export interface ExternalDocumentLookupProvider {
  lookup(
    documentNumber: string,
    documentType?: string,
  ): Promise<ExternalLookupResult | null>;
}

export interface ExternalLookupResult {
  first_name: string;
  last_name: string;
  document_type: string;
  document_number: string;
  email?: string;
  phone?: string;
  address?: string;
  legal_name?: string;
  verification_digit?: string;
  person_type?: 'NATURAL' | 'JURIDICA';
  registration_status?: string;
}

@Injectable()
export class CustomerLookupService {
  constructor(private readonly customersService: CustomersService) {}

  /**
   * QUI-1265 — solo clientes de esta tienda: el de otra tienda con la misma
   * cédula no se devuelve ni se vincula por buscarlo.
   */
  async lookupByDocument(
    storeId: number,
    organizationId: number,
    documentNumber: string,
    documentType?: string,
  ): Promise<CustomerLookupResult | null> {
    const customer = await this.customersService.findByDocumentInOrganization(
      organizationId,
      documentNumber,
      documentType,
      storeId,
    );
    return customer
      ? { customer, needs_store_link: false, linked: false }
      : null;
  }
}
