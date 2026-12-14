import { Controller, Get } from '@nestjs/common';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { VeilleService } from '../alertes/veille.service';
import { Public } from './auth.guard';
import { PrismaService } from './prisma.service';

/** Commit déployé, écrit par GitHub Actions : le déploiement vérifie que c'est bien la nouvelle version qui répond. */
const FICHIER = join(__dirname, '..', 'VERSION');
const version = existsSync(FICHIER) ? readFileSync(FICHIER, 'utf8').trim() : 'locale';

@Controller('sante')
export class SanteController {
  constructor(private readonly db: PrismaService, private readonly veille: VeilleService) {}

  @Public()
  @Get()
  async sante() {
    await this.db.$queryRaw`SELECT 1`;
    // Le serveur appelle cette adresse toutes les 5 minutes : c'est l'horloge des relances.
    void this.veille.passer();
    return { ok: true, service: 'galseneat-api', version, heure: new Date().toISOString() };
  }
}
