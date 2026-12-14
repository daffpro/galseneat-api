import { BadRequestException, Body, Controller, Get, HttpCode, HttpException, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { Acteur, Moi, Roles, SansAbonnement } from '../core/auth.guard';
import { JournalService } from '../core/journal.service';
import { PrismaService } from '../core/prisma.service';
import { FacturationService, MESSAGES_PACK, MOYENS_DECLARES, PACKS, pack } from './facturation.service';

class PaiementDto {
  @IsIn(['abonnement', 'commission', 'sponsor']) type!: 'abonnement' | 'commission' | 'sponsor';
  @IsOptional() @IsInt() @Min(1) @Max(30) jours?: number;
  @IsOptional() @IsString() @MaxLength(64) publication?: string;
  @IsOptional() @IsInt() @Min(1) @Max(12) mois?: number;
  @IsOptional() @IsIn([...PACKS]) pack?: number;
  @IsOptional() @IsInt() @Min(1) montant?: number;
  @IsIn([...MOYENS_DECLARES]) moyen!: string;
  @IsOptional() @IsString() @MaxLength(60) reference?: string;
}

/** Ce que la boutique doit à la plateforme : abonnement, commissions, badges. */
@Roles('PROPRIETAIRE', 'GERANT')
@SansAbonnement()
@Controller('facturation')
export class FacturationController {
  constructor(private readonly db: PrismaService, private readonly facturation: FacturationService, private readonly journal: JournalService) {}

  @Get()
  etat(@Moi() a: Acteur) {
    return this.facturation.etat(a.shop);
  }

  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @Post('paiements')
  declarer(@Moi() a: Acteur, @Body() b: PaiementDto) {
    return this.facturation.declarer(a.shop, a.sub, b);
  }

  /** Mois d'essai gratuit, sans engagement : une fois par boutique. */
  @Roles('PROPRIETAIRE')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @Post('essai')
  essai(@Moi() a: Acteur) {
    return this.facturation.commencerEssai(a.shop, a.sub);
  }

  /** Demande du badge Vérifié. Les justificatifs se montrent à GalsenEAT en privé : ils ne passent jamais par l'API. */
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @Post('verification')
  async verification(@Moi() a: Acteur) {
    const s = await this.db.shop.findUniqueOrThrow({ where: { id: a.shop } });
    if (s.verifiedAt) throw new BadRequestException('Votre boutique est déjà vérifiée');
    if (pack(s) < 3) throw new HttpException(MESSAGES_PACK[3], 402);
    if (!s.phone || !s.address?.trim() || !s.city?.trim()) throw new BadRequestException('Complétez d’abord le téléphone, l’adresse et la ville de la boutique');
    if (!s.verificationAskedAt) {
      await this.db.shop.update({ where: { id: a.shop }, data: { verificationAskedAt: new Date() } });
      await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, action: 'facturation.verification', summary: 'Badge Vérifié demandé' });
    }
    return { ok: true };
  }
}
