import { BadRequestException, CallHandler, ExecutionContext, HttpException, HttpStatus, Injectable, NestInterceptor, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerGuard } from '@nestjs/throttler';
import { Observable, catchError, tap, throwError } from 'rxjs';

/**
 * Barrières contre les robots, en plus de la limite par minute de chaque route.
 * - inscription : comptes créés et essais ratés par adresse, et un plafond pour toute la plateforme ;
 * - connexion : seuls les échecs comptent, toutes connexions confondues (boutique, PIN, client, livreur, administration) ;
 * - oubli : demandes de code, que quelqu'un doit traiter à la main.
 * Inscription et oubli : une case cachée (« relais ») que seul un robot remplit.
 * Plusieurs clients partagent souvent la même adresse (opérateur mobile) : les plafonds leur laissent de la place.
 */
type Porte = 'inscription' | 'connexion' | 'oubli';
export const ContreRobots = (porte: Porte) => SetMetadata('robots', porte);

const MIN = 60_000;
const COMPTES_HEURE = Number(process.env.INSCRIPTIONS_PAR_HEURE) || 15;
const TOTAL_HEURE = Number(process.env.INSCRIPTIONS_TOTAL_HEURE) || 300;
const ECHECS = Number(process.env.ECHECS_CONNEXION) || 40;

/** Une adresse IPv6 change à volonté dans son réseau : on retient le réseau (/64), pas l'adresse. */
export function adresse(ip = ''): string {
  if (!ip.includes(':')) return ip;
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1];
  const [debut, fin] = ip.toLowerCase().split('%')[0].split('::');
  const g = debut ? debut.split(':') : [];
  const s = fin ? fin.split(':') : [];
  if (fin !== undefined) g.push(...Array(Math.max(0, 8 - g.length - s.length)).fill('0'), ...s);
  return g.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':');
}

/** Limite par minute, comptée par réseau. */
@Injectable()
export class LimiteGuard extends ThrottlerGuard {
  protected override async getTracker(req: Record<string, any>) {
    return adresse(req['ip']);
  }
}

@Injectable()
export class RobotsInterceptor implements NestInterceptor {
  private compteurs = new Map<string, { n: number; fin: number }>();
  private menage = 0;

  constructor(private readonly reflector: Reflector) {}

  /** Réserve une place ; refuse si le plafond est atteint. Renvoie de quoi la rendre. */
  private prendre(cle: string, max: number, duree: number, message: string) {
    const t = Date.now();
    if (t > this.menage) {
      this.menage = t + MIN;
      for (const [k, c] of this.compteurs) if (c.fin <= t) this.compteurs.delete(k);
    }
    let c = this.compteurs.get(cle);
    if (!c || c.fin <= t) this.compteurs.set(cle, (c = { n: 0, fin: t + duree }));
    if (c.n >= max) throw new HttpException(`${message} Réessayez dans ${Math.ceil((c.fin - t) / MIN)} min.`, HttpStatus.TOO_MANY_REQUESTS);
    c.n++;
    const place = c;
    return () => void place.n--;
  }

  intercept(ctx: ExecutionContext, suite: CallHandler): Observable<unknown> {
    const porte = this.reflector.get<Porte | undefined>('robots', ctx.getHandler());
    if (!porte) return suite.handle();
    const req = ctx.switchToHttp().getRequest();
    const ip = adresse(req.ip);
    // Case invisible pour une personne : seul un robot la remplit.
    if (porte !== 'connexion' && req.body?.relais) throw new BadRequestException(porte === 'oubli' ? 'Demande refusée' : 'Inscription refusée');
    if (porte === 'oubli') {
      this.prendre(`oubli ${ip}`, 12, 60 * MIN, 'Trop de demandes.');
      return suite.handle();
    }
    if (porte === 'connexion') {
      const rendre = this.prendre(`connexion ${ip}`, ECHECS, 15 * MIN, 'Trop d’essais ratés depuis cette connexion internet.');
      return suite.handle().pipe(
        tap(() => rendre()),
        // Une panne ou un compte déjà bloqué n'est pas un mot de passe raté.
        catchError((e) => (![400, 401].includes(statut(e)) && rendre(), throwError(() => e))),
      );
    }
    const ratee = this.prendre(`essai ${ip}`, COMPTES_HEURE * 3, 60 * MIN, 'Trop d’essais d’inscription.');
    const creee = this.prendre(`inscription ${ip}`, COMPTES_HEURE, 60 * MIN, 'Trop de comptes créés depuis cette connexion internet.');
    const total = this.prendre('inscription', TOTAL_HEURE, 60 * MIN, 'Les inscriptions sont momentanément limitées.');
    return suite.handle().pipe(
      tap(() => ratee()),
      catchError((e) => (creee(), total(), throwError(() => e))),
    );
  }
}

const statut = (e: unknown) => (e instanceof HttpException ? e.getStatus() : 500);
