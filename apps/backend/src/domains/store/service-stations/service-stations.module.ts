import { Module, OnModuleInit } from '@nestjs/common';
import { ServiceIndustryGuard } from '../../../common/guards/service-industry.guard';
import { ResponseModule } from '@common/responses/response.module';
import { ServiceStationsController } from './service-stations.controller';
import { ServiceStationsService } from './service-stations.service';
import { ServiceAllocationExpiryJob } from './jobs/service-allocation-expiry.job';
import { RateWindowsController } from './rate-windows/rate-windows.controller';
import { RateWindowsService } from './rate-windows/rate-windows.service';
import { RentalQuoteService } from './rental-quote/rental-quote.service';
import { ShippingModule } from '../shipping/shipping.module'; // ShippingTaxService: impuesto del alquiler de estación
import { S3Module } from '@common/services/s3.module';
import { ProductsModule } from '../products/products.module'; // QUI-1413: el servicio de reserva de cada estación
import { BusinessHoursService } from '../reservations/business-hours/business-hours.service';
import { StationBookingOfferService } from './booking-offer/booking-offer.service';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createServiceStationTools } from '../../../ai-engine/tools/domains/venue-lists.tools';
import { StoreLookupsService } from '../../../ai-engine/store-lookups.service';
import { StoreModuleGateService } from '../../../common/access/store-module-gate.service';

@Module({
  imports: [ResponseModule, ShippingModule, ProductsModule, S3Module],
  controllers: [ServiceStationsController, RateWindowsController],
  providers: [
    ServiceStationsService,
    StationBookingOfferService,
    BusinessHoursService,
    ServiceAllocationExpiryJob,
    ServiceIndustryGuard,
    RateWindowsService,
    RentalQuoteService,
  ],
  exports: [RentalQuoteService, ServiceStationsService],
})
export class ServiceStationsModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly serviceStationsService: ServiceStationsService,
    private readonly storeLookups: StoreLookupsService,
    private readonly storeModuleGate: StoreModuleGateService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createServiceStationTools({
        serviceStationsService: this.serviceStationsService,
        lookups: this.storeLookups,
        moduleGate: this.storeModuleGate,
      }),
    );
  }
}
