import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsIn, IsOptional, IsString, Length } from 'class-validator';
import { JournalAdminService } from '../admin/journal-admin.service';
import { Acteur, Administrateur, Client, Moi, MoiAdmin, MoiClient, PourAdmin, PourClient, Roles, SansAbonnement } from '../core/auth.guard';
import { DECISIONS, LitigesService, MOTIFS, SOLUTIONS } from './litiges.service';

class ProblemeDto {
  @IsIn(MOTIFS) motif!: string;
  @IsString() @Length(5, 600) texte!: string;
}
class ReponseDto {
  @IsIn(SOLUTIONS) solution!: string;
  @IsString() @Length(2, 600) texte!: string;
}
class DecisionDto {
  @IsIn(DECISIONS) decision!: string;
  @IsString() @Length(2, 600) note!: string;
  @IsOptional() @IsBoolean() sansCommission?: boolean;
}

@PourClient()
@Controller('market/commandes/:id/probleme')
export class LitigesClientController {
  constructor(private readonly litiges: LitigesService) {}

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post()
  ouvrir(@MoiClient() k: Client, @Param('id') id: string, @Body() b: ProblemeDto) {
    return this.litiges.ouvrir(id, k.sub, b.motif, b.texte);
  }

  @HttpCode(200)
  @Post('regle')
  regle(@MoiClient() k: Client, @Param('id') id: string) {
    return this.litiges.regle(id, k.sub);
  }
}

@SansAbonnement()
@Roles('PROPRIETAIRE', 'GERANT')
@Controller('problemes')
export class LitigesBoutiqueController {
  constructor(private readonly litiges: LitigesService) {}

  @Get()
  liste(@Moi() a: Acteur) {
    return this.litiges.deBoutique(a.shop);
  }

  @HttpCode(200)
  @Post(':id/reponse')
  repondre(@Moi() a: Acteur, @Param('id') id: string, @Body() b: ReponseDto) {
    return this.litiges.repondre(a.shop, a.sub, id, b.solution, b.texte);
  }
}

@PourAdmin()
@Controller('admin/problemes')
export class LitigesAdminController {
  constructor(private readonly litiges: LitigesService, private readonly trace: JournalAdminService) {}

  @Get()
  liste(@Query('statut') statut?: string) {
    return this.litiges.pourAdmin(statut);
  }

  @HttpCode(200)
  @Post(':id/decision')
  async trancher(@MoiAdmin() m: Administrateur, @Param('id') id: string, @Body() b: DecisionDto) {
    const numero = await this.litiges.trancher(id, b.decision, b.note, b.sansCommission === true);
    await this.trace.ecrire(m, 'probleme', `Problème sur ${numero} tranché${b.sansCommission ? ', commission annulée' : ''} : ${b.note.trim()}`);
    return { ok: true };
  }
}
