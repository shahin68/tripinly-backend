import { Module } from '@nestjs/common';
import { WikimediaClient } from '../places/wikimedia.client';
import { FameService } from './fame.service';
import { OsmImportService } from './osm-import.service';

/** The import itself, for the worker and the `osm:import` script. */
@Module({
  providers: [OsmImportService, FameService, WikimediaClient],
  exports: [OsmImportService, FameService],
})
export class OsmImportModule {}
