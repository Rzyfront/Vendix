import { Module } from '@nestjs/common';
import { GeoIpService } from './geoip.service';

/** Una sola instancia para todos: la base pesa decenas de MB en memoria. */
@Module({ providers: [GeoIpService], exports: [GeoIpService] })
export class GeoIpModule {}
