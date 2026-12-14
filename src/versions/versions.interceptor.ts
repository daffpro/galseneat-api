import { CallHandler, ExecutionContext, HttpException, Injectable, NestInterceptor } from '@nestjs/common';
import { APPLIS, Appli, NOMS, VERSION, VersionsService } from './versions.service';

/** Toujours ouvertes, même à une appli trop ancienne : savoir qu'il faut mettre à jour, voir les photos. */
const OUVERTES = /^\/api\/(acces|sante|medias)(\/|\?|$)/;

/**
 * Les applis installées envoient `X-Appli: market/1.2.0` ; les sites, toujours à jour, n'envoient rien.
 * Une version trop ancienne reçoit 426. Jamais pour Livreur : l'appli attend la fin de la course pour se bloquer.
 */
@Injectable()
export class VersionsInterceptor implements NestInterceptor {
  constructor(private readonly versions: VersionsService) {}

  async intercept(ctx: ExecutionContext, suite: CallHandler) {
    const req = ctx.switchToHttp().getRequest();
    const [appli, version] = String(req.headers['x-appli'] ?? '').split('/') as [Appli, string];
    if (!APPLIS.includes(appli) || !VERSION.test(version ?? '')) return suite.handle();
    this.versions.noter(appli, version, req);
    if (appli !== 'livreur' && !OUVERTES.test(req.originalUrl)) {
      const r = await this.versions.etat(appli, version);
      if (r.etat === 'obligatoire') throw new HttpException({ statusCode: 426, message: `Mettez ${NOMS[appli]} à jour pour continuer.`, ...r }, 426);
    }
    return suite.handle();
  }
}
