import { CanActivate, createParamDecorator, ExecutionContext, ForbiddenException, HttpException, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { abonne, pack } from '../facturation/facturation.service';
import { CloudflareService } from './cloudflare.service';
import { PrismaService } from './prisma.service';
import { Role } from './regles';

/** Jeton d'un membre de boutique (appli métier). */
export interface Acteur {
  t: 'staff';
  sub: string; // id employé
  shop: string; // id boutique
  role: Role;
  v: number; // tokenVersion
  dev?: string; // appareil
  w?: 1; // session de l'interface web, réservée aux boutiques abonnées
  droits: string[]; // accès en plus d'un vendeur (lus en base, jamais dans le jeton)
}
/** Jeton d'un client de la place de marché. */
export interface Client {
  t: 'client';
  sub: string;
  v: number;
}
/** Jeton d'un livreur. */
export interface Livreur {
  t: 'livreur';
  sub: string;
  v: number;
}
/** Jeton d'un administrateur de la plateforme. */
export interface Administrateur {
  t: 'admin';
  sub: string;
  v: number;
}

/** Jeton limité aux alertes : gardé par le téléphone pour vérifier les nouveautés, il n'ouvre rien d'autre. */
export interface Veilleur {
  t: 'alertes';
  de: 'staff' | 'client';
  sub: string;
  v: number;
}

export const Public = () => SetMetadata('public', true);
/** Route réservée aux clients de la place de marché. */
export const PourClient = () => SetMetadata('client', true);
/** Route réservée aux livreurs. */
export const PourLivreur = () => SetMetadata('livreur', true);
/** Route réservée à l'administration de la plateforme. */
export const PourAdmin = () => SetMetadata('admin', true);
/** Route ouverte à l'interface web même sans abonnement (se connecter, payer). */
export const SansAbonnement = () => SetMetadata('sansAbonnement', true);
export const Roles = (...roles: Role[]) => SetMetadata('roles', roles);
export const Moi = createParamDecorator((_: unknown, ctx: ExecutionContext): Acteur => ctx.switchToHttp().getRequest().acteur);
export const MoiClient = createParamDecorator((_: unknown, ctx: ExecutionContext): Client => ctx.switchToHttp().getRequest().client);
export const MoiLivreur = createParamDecorator((_: unknown, ctx: ExecutionContext): Livreur => ctx.switchToHttp().getRequest().livreur);
export const MoiAdmin = createParamDecorator((_: unknown, ctx: ExecutionContext): Administrateur => ctx.switchToHttp().getRequest().admin);

/**
 * Tout est protégé par défaut. Chaque requête vérifie le jeton ET la base :
 * employé actif, boutique active, version du jeton (déconnexion forcée), appareil non révoqué.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly jwt: JwtService, private readonly reflector: Reflector, private readonly db: PrismaService, private readonly cloudflare: CloudflareService) {}

  async canActivate(ctx: ExecutionContext) {
    const cibles = [ctx.getHandler(), ctx.getClass()];
    const req = ctx.switchToHttp().getRequest();
    // Avant tout le reste, et même pour la page de connexion de l'administration.
    if (this.reflector.getAllAndOverride<boolean>('admin', cibles)) await this.cloudflare.exiger(req.headers['cf-access-jwt-assertion']);
    if (this.reflector.getAllAndOverride<boolean>('public', cibles)) return true;
    const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (!token) throw new UnauthorizedException('Connexion requise');
    let charge: Acteur | Client | Administrateur | Livreur;
    try {
      charge = await this.jwt.verifyAsync(token);
    } catch {
      throw new UnauthorizedException('Session expirée');
    }

    if (this.reflector.getAllAndOverride<boolean>('admin', cibles)) {
      if (charge.t !== 'admin') throw new ForbiddenException();
      const a = await this.db.admin.findUnique({ where: { id: charge.sub }, select: { tokenVersion: true } });
      if (!a || a.tokenVersion !== charge.v) throw new UnauthorizedException('Session expirée');
      req.admin = charge;
      return true;
    }

    if (this.reflector.getAllAndOverride<boolean>('client', cibles)) {
      if (charge.t !== 'client') throw new ForbiddenException();
      const c = await this.db.customer.findUnique({ where: { id: charge.sub }, select: { tokenVersion: true, active: true } });
      if (!c || !c.active || c.tokenVersion !== charge.v) throw new UnauthorizedException('Session expirée');
      req.client = charge;
      return true;
    }

    if (this.reflector.getAllAndOverride<boolean>('livreur', cibles)) {
      if (charge.t !== 'livreur') throw new ForbiddenException();
      const c = await this.db.courier.findUnique({ where: { id: charge.sub }, select: { tokenVersion: true, active: true } });
      if (!c || !c.active || c.tokenVersion !== charge.v) throw new UnauthorizedException('Session expirée');
      req.livreur = charge;
      return true;
    }

    if (charge.t !== 'staff') throw new ForbiddenException();
    const e = await this.db.employee.findUnique({
      where: { id: charge.sub },
      select: { active: true, tokenVersion: true, role: true, rights: true, shop: { select: { active: true, subscriptionUntil: true, plan: true } } },
    });
    if (!e || !e.active || !e.shop.active || e.tokenVersion !== charge.v) throw new UnauthorizedException('Accès retiré');
    if (charge.dev) {
      const d = await this.db.device.findUnique({ where: { id: charge.dev }, select: { revoked: true } });
      if (d?.revoked) throw new UnauthorizedException('Appareil retiré par le propriétaire');
    }
    if (charge.w && !abonne(e.shop) && !this.reflector.getAllAndOverride<boolean>('sansAbonnement', cibles)) {
      throw new HttpException('Pro web fait partie des packs GalsenEAT Pro, dès le Pack 1.', 402);
    }
    // Sur Pro web, les membres de l'équipe entrent avec le Pack 2.
    if (charge.w && e.role !== 'PROPRIETAIRE' && pack(e.shop) < 2 && !this.reflector.getAllAndOverride<boolean>('sansAbonnement', cibles)) {
      throw new HttpException('L’équipe fait partie du Pack 2 : demandez au propriétaire de la boutique.', 402);
    }
    // Le rôle vient de la base (un changement de rôle s'applique tout de suite).
    req.acteur = { ...charge, role: e.role as Role, droits: e.rights.split(',').filter(Boolean) };
    const roles = this.reflector.getAllAndOverride<Role[]>('roles', cibles);
    if (roles && !roles.includes(e.role as Role)) throw new ForbiddenException('Action réservée');
    return true;
  }
}
