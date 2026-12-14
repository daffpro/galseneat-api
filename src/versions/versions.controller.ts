import { Body, Controller, Get, Param, ParseEnumPipe, Patch, Query } from '@nestjs/common';
import { IsIn, Matches } from 'class-validator';
import { JournalAdminService } from '../admin/journal-admin.service';
import { Administrateur, MoiAdmin, PourAdmin, Public } from '../core/auth.guard';
import { APPLIS, Appli, NOMS, VERSION, VersionsService } from './versions.service';

class MaVersionDto {
  @IsIn(APPLIS) appli!: Appli;
  @Matches(VERSION) version!: string;
}
const OU_VIDE = /^(\d{1,3}\.\d{1,3}\.\d{1,3})?$/;
class ReglerDto {
  @Matches(OU_VIDE, { message: 'Écrivez la dernière version comme 1.2.0' }) derniere!: string;
  @Matches(OU_VIDE, { message: 'Écrivez la version obligatoire comme 1.2.0' }) mini!: string;
}

/** L'appli demande si elle est encore à jour, à l'ouverture. */
@Controller('acces/version')
export class VersionsController {
  constructor(private readonly versions: VersionsService) {}

  @Public()
  @Get()
  etat(@Query() q: MaVersionDto) {
    return this.versions.etat(q.appli, q.version);
  }
}

@PourAdmin()
@Controller('admin/versions')
export class VersionsAdminController {
  constructor(private readonly versions: VersionsService, private readonly trace: JournalAdminService) {}

  @Get()
  liste() {
    return this.versions.tableau();
  }

  @Patch(':appli')
  async regler(@MoiAdmin() m: Administrateur, @Param('appli', new ParseEnumPipe(Object.fromEntries(APPLIS.map((a) => [a, a])))) appli: Appli, @Body() b: ReglerDto) {
    await this.versions.regler(appli, b.mini, b.derniere);
    await this.trace.ecrire(m, 'versions', `${NOMS[appli]} : dernière version ${b.derniere || 'non indiquée'}, obligatoire ${b.mini ? `depuis ${b.mini}` : 'non'}`);
    return this.versions.tableau();
  }
}
