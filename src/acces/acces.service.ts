import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AccessRequest } from '@prisma/client';
import { comparer, hacher } from '../core/empreintes';
import { codeAleatoire, telephone, verifierMotDePasse } from '../core/outils';
import { JournalService } from '../core/journal.service';
import { PrismaService } from '../core/prisma.service';

export const COMPTES = ['boutique', 'client', 'livreur'] as const;
export type Compte = (typeof COMPTES)[number];
const ESSAIS = 5;
const VALIDITE_H = 24;
const REFUS = 'Code incorrect ou expiré. Demandez-en un nouveau.';

/**
 * Mot de passe oublié, sans SMS : la personne fait une demande, l'administration envoie un code
 * sur le WhatsApp du numéro enregistré, et ce code permet de choisir un nouveau mot de passe.
 */
@Injectable()
export class AccesService {
  constructor(private readonly db: PrismaService, private readonly journal: JournalService) {}

  private async compte(kind: Compte, phone: string): Promise<{ id: string; nom: string } | null> {
    if (kind === 'client') {
      const c = await this.db.customer.findUnique({ where: { phone } });
      return c?.active ? { id: c.id, nom: c.name } : null;
    }
    if (kind === 'livreur') {
      const c = await this.db.courier.findUnique({ where: { phone } });
      return c?.active ? { id: c.id, nom: c.name } : null;
    }
    // Même compte que celui retenu à la connexion par mot de passe (propriétaire ou gérant).
    const l = await this.db.employee.findMany({ where: { phone, active: true, passwordHash: { not: null } }, include: { shop: { select: { name: true, active: true } } }, orderBy: { createdAt: 'asc' } });
    const ouvertes = l.filter((x) => x.shop.active);
    const e = ouvertes.find((x) => x.role === 'PROPRIETAIRE') ?? ouvertes[0];
    return e ? { id: e.id, nom: `${e.name} · ${e.shop.name}` } : null;
  }

  /** La réponse est la même que le numéro existe ou non. */
  async demander(kind: Compte, brut: string) {
    const phone = telephone(brut);
    const c = await this.compte(kind, phone);
    if (!c) return;
    const deja = await this.db.accessRequest.findFirst({ where: { kind, accountId: c.id, status: 'attente' } });
    if (!deja) await this.db.accessRequest.create({ data: { kind, accountId: c.id, phone, name: c.nom } });
  }

  async changer(kind: Compte, brut: string, code: string, nouveau: string, ip?: string) {
    const phone = telephone(brut);
    verifierMotDePasse(nouveau);
    const d = await this.db.accessRequest.findFirst({ where: { kind, phone, status: 'code', expiresAt: { gt: new Date() } }, orderBy: { decidedAt: 'desc' } });
    if (!d?.codeHash) throw new BadRequestException(REFUS);
    // L'essai est compté avant la comparaison : des envois simultanés ne donnent pas d'essais en plus.
    const { count } = await this.db.accessRequest.updateMany({ where: { id: d.id, status: 'code', tries: { lt: ESSAIS } }, data: { tries: { increment: 1 } } });
    if (!count || !(await comparer(code.trim().toUpperCase(), d.codeHash))) throw new BadRequestException(REFUS);
    const pris = await this.db.accessRequest.updateMany({ where: { id: d.id, status: 'code' }, data: { status: 'fait', codeHash: null } });
    if (!pris.count) throw new BadRequestException(REFUS);
    const data = { passwordHash: await hacher(nouveau, 12), tokenVersion: { increment: 1 }, failedLogins: 0, lockedUntil: null };
    if (kind === 'client') await this.db.customer.update({ where: { id: d.accountId }, data });
    else if (kind === 'livreur') await this.db.courier.update({ where: { id: d.accountId }, data });
    else {
      const e = await this.db.employee.update({ where: { id: d.accountId }, data });
      await this.journal.ecrire({ shopId: e.shopId, employeeId: e.id, action: 'securite.mot_de_passe', summary: 'Mot de passe remplacé avec un code GalsenEAT, appareils déconnectés', ip });
    }
  }

  async liste() {
    const l = await this.db.accessRequest.findMany({ where: { OR: [{ status: 'attente' }, { createdAt: { gt: new Date(Date.now() - 30 * 864e5) } }] }, orderBy: { createdAt: 'desc' }, take: 200 });
    const expire = (d: AccessRequest) => d.status === 'code' && (!d.expiresAt || d.expiresAt < new Date() || d.tries >= ESSAIS);
    return l.map((d) => ({ id: d.id, type: d.kind, telephone: d.phone, nom: d.name, statut: expire(d) ? 'expire' : d.status, date: d.createdAt, decision: d.decidedAt }));
  }

  /** Le code n'est montré qu'une fois ; en demander un autre annule le précédent. */
  async donnerCode(id: string) {
    const d = await this.db.accessRequest.findUnique({ where: { id } });
    if (!d || !['attente', 'code'].includes(d.status)) throw new NotFoundException('Demande introuvable ou déjà traitée');
    const code = codeAleatoire(8);
    await this.db.accessRequest.updateMany({ where: { kind: d.kind, accountId: d.accountId, status: 'code', id: { not: id } }, data: { status: 'refusee', codeHash: null } });
    await this.db.accessRequest.update({ where: { id }, data: { status: 'code', codeHash: await hacher(code, 10), expiresAt: new Date(Date.now() + VALIDITE_H * 3600e3), tries: 0, decidedAt: new Date() } });
    return { code, telephone: d.phone, nom: d.name, type: d.kind, heures: VALIDITE_H };
  }

  /**
   * Réinitialisation lancée par l'administration, sans demande de la personne : même code à usage unique,
   * envoyé sur le WhatsApp du numéro enregistré. L'administration ne voit ni ne choisit jamais le mot de passe.
   * Pour une boutique, `id` est celui de la boutique : le compte est celui du propriétaire.
   */
  async reinitialiser(kind: Compte, id: string) {
    let c: { id: string; phone: string; nom: string } | null = null;
    if (kind === 'client') {
      const x = await this.db.customer.findFirst({ where: { id, deletedAt: null } });
      c = x && { id: x.id, phone: x.phone, nom: x.name };
    } else if (kind === 'livreur') {
      const x = await this.db.courier.findUnique({ where: { id } });
      c = x && { id: x.id, phone: x.phone, nom: x.name };
    } else {
      const l = await this.db.employee.findMany({ where: { shopId: id, active: true, passwordHash: { not: null } }, include: { shop: { select: { name: true } } }, orderBy: { createdAt: 'asc' } });
      const e = l.find((x) => x.role === 'PROPRIETAIRE') ?? l.find((x) => x.role === 'GERANT');
      c = e ? { id: e.id, phone: e.phone, nom: `${e.name} · ${e.shop.name}` } : null;
    }
    if (!c) throw new NotFoundException(kind === 'boutique' ? 'Cette boutique n’a pas de propriétaire avec un mot de passe.' : 'Compte introuvable.');
    // Les demandes en attente pour ce compte sont traitées par ce code.
    await this.db.accessRequest.updateMany({ where: { kind, accountId: c.id, status: 'attente' }, data: { status: 'refusee', decidedAt: new Date() } });
    const d = await this.db.accessRequest.create({ data: { kind, accountId: c.id, phone: c.phone, name: c.nom } });
    return this.donnerCode(d.id);
  }

  async refuser(id: string) {
    const { count } = await this.db.accessRequest.updateMany({ where: { id, status: { in: ['attente', 'code'] } }, data: { status: 'refusee', codeHash: null, decidedAt: new Date() } });
    if (!count) throw new NotFoundException('Demande introuvable ou déjà traitée');
    return this.db.accessRequest.findUniqueOrThrow({ where: { id } });
  }
}
