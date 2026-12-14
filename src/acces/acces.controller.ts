import { Body, Controller, Get, HttpCode, Ip, Param, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsIn, IsString, Length, MaxLength } from 'class-validator';
import { JournalAdminService } from '../admin/journal-admin.service';
import { Administrateur, MoiAdmin, PourAdmin, Public } from '../core/auth.guard';
import { ContreRobots } from '../core/robots';
import { FacturationService } from '../facturation/facturation.service';
import { AccesService, COMPTES, Compte } from './acces.service';

class DemandeDto {
  @IsIn(COMPTES) type!: Compte;
  @IsString() @MaxLength(20) telephone!: string;
}
class ReinitDto {
  @IsIn(COMPTES) type!: Compte;
  @IsString() @Length(1, 64) id!: string;
}
class NouveauDto extends DemandeDto {
  @IsString() @Length(8, 12) code!: string;
  @IsString() @Length(8, 100) nouveau!: string;
}

/** Mot de passe oublié, pour les boutiques, les clients et les livreurs. */
@Controller('acces')
export class AccesController {
  constructor(private readonly acces: AccesService, private readonly facturation: FacturationService) {}

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @ContreRobots('oubli')
  @Post('oubli')
  async oubli(@Body() b: DemandeDto) {
    await this.acces.demander(b.type, b.telephone);
    return { ok: true, whatsapp: (await this.facturation.reglages()).whatsapp };
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @ContreRobots('connexion')
  @Post('nouveau')
  async nouveau(@Body() b: NouveauDto, @Ip() ip: string) {
    await this.acces.changer(b.type, b.telephone, b.code, b.nouveau, ip);
    return { ok: true };
  }

  /** Où télécharger les applis : vide tant que l'administration n'a pas donné le lien. */
  @Public()
  @Get('applis')
  async applis() {
    const r = await this.facturation.reglages();
    return { pro: r.appPro, market: r.appMarket, livreur: r.appLivreur };
  }
}

@PourAdmin()
@Controller('admin/acces')
export class AccesAdminController {
  constructor(private readonly acces: AccesService, private readonly trace: JournalAdminService) {}

  @Get()
  liste() {
    return this.acces.liste();
  }

  @HttpCode(200)
  @Post(':id/code')
  async code(@MoiAdmin() m: Administrateur, @Param('id') id: string) {
    const r = await this.acces.donnerCode(id);
    await this.trace.ecrire(m, 'acces', `Code d’accès créé pour ${r.nom} (${r.telephone})`);
    return r;
  }

  /** Réinitialiser le mot de passe d'un compte, sans attendre sa demande. */
  @HttpCode(200)
  @Post('reinitialiser')
  async reinitialiser(@MoiAdmin() m: Administrateur, @Body() b: ReinitDto) {
    const r = await this.acces.reinitialiser(b.type, b.id);
    await this.trace.ecrire(m, 'acces', `Mot de passe réinitialisé : code créé pour ${r.nom} (${r.telephone})`);
    return r;
  }

  @HttpCode(200)
  @Post(':id/refuser')
  async refuser(@MoiAdmin() m: Administrateur, @Param('id') id: string) {
    const d = await this.acces.refuser(id);
    await this.trace.ecrire(m, 'acces', `Demande de mot de passe refusée : ${d.name} (${d.phone})`);
    return { ok: true };
  }
}
