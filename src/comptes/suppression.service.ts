import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { comparer } from '../core/empreintes';
import { rmSync } from 'fs';
import { join } from 'path';
import { json } from '../core/outils';
import { PrismaService } from '../core/prisma.service';
import { FacturationService } from '../facturation/facturation.service';
import { EN_COURS } from '../livraison/livraison.service';
import { DOSSIER_MEDIAS } from '../medias/medias.controller';

/** Commandes Market qui ne sont pas terminées ; une location l'est quand l'article est rendu. */
const OUVERTES = { OR: [{ status: { in: ['recue', 'preparation', 'prete'] }, receivedAt: null }, { kind: 'location', returnedAt: null, status: { not: 'annulee' } }] };
const LIVRAISON_ANONYME = { customerName: 'Client', customerPhone: '', address: '', note: null, items: '[]' };

/**
 * Suppression d'un compte, par son propriétaire et tout de suite. Les données personnelles sont effacées ;
 * il ne reste que les montants (commandes, commissions, paiements), sans nom ni numéro, pour la comptabilité.
 * Les sauvegardes s'effacent d'elles-mêmes au bout de 14 jours.
 */
@Injectable()
export class SuppressionService {
  private readonly log = new Logger('Suppression');
  constructor(private readonly db: PrismaService, private readonly facturation: FacturationService) {}

  private async verifier(motDePasse: string, hash: string | null | undefined) {
    if (!hash || !(await comparer(motDePasse, hash))) throw new BadRequestException('Mot de passe incorrect');
  }

  private trace(summary: string) {
    return this.db.adminLog.create({ data: { adminName: 'Le propriétaire', action: 'suppression', summary } });
  }

  async client(id: string, motDePasse: string) {
    const c = await this.db.customer.findUniqueOrThrow({ where: { id } });
    await this.verifier(motDePasse, c.passwordHash);
    const reste = await this.db.marketOrder.findFirst({ where: { customerId: id, ...OUVERTES }, select: { number: true } });
    if (reste) throw new BadRequestException(`La commande ${reste.number} n’est pas terminée. Annulez-la ou attendez la remise, puis recommencez.`);
    await this.db.$transaction(async (tx) => {
      const commandes = (await tx.marketOrder.findMany({ where: { customerId: id }, select: { id: true } })).map((o) => o.id);
      await tx.postLike.deleteMany({ where: { customerId: id } });
      await tx.follow.deleteMany({ where: { customerId: id } });
      await tx.postComment.deleteMany({ where: { customerId: id } });
      await tx.report.deleteMany({ where: { customerId: id } });
      await tx.accessRequest.deleteMany({ where: { kind: 'client', accountId: id } });
      // La note compte toujours pour l'article, le texte et le nom disparaissent.
      await tx.review.updateMany({ where: { customerId: id }, data: { text: null, reply: null } });
      await tx.dispute.updateMany({ where: { customerId: id }, data: { text: '', reply: null } });
      await tx.dispute.updateMany({ where: { customerId: id, status: { not: 'clos' } }, data: { status: 'clos', decision: 'compte_supprime', closedAt: new Date() } });
      await tx.marketOrder.updateMany({ where: { customerId: id }, data: { address: null, note: null } });
      await tx.delivery.updateMany({ where: { marketOrderId: { in: commandes } }, data: LIVRAISON_ANONYME });
      await tx.customer.update({
        where: { id },
        data: { name: 'Client', phone: `supprime:${id}`, passwordHash: '', address: null, city: null, active: false, deletedAt: new Date(), tokenVersion: { increment: 1 }, failedLogins: 0, lockedUntil: null },
      });
    });
    await this.trace('Un client a supprimé son compte');
    return { ok: true };
  }

  async boutique(shopId: string, employeeId: string, motDePasse: string) {
    const e = await this.db.employee.findFirst({ where: { id: employeeId, shopId }, select: { role: true, passwordHash: true } });
    if (e?.role !== 'PROPRIETAIRE') throw new ForbiddenException('Seul le propriétaire peut supprimer la boutique');
    await this.verifier(motDePasse, e.passwordHash);
    const [commande, livraison, litige, attente, compte] = await Promise.all([
      this.db.marketOrder.findFirst({ where: { shopId, ...OUVERTES }, select: { number: true } }),
      this.db.delivery.findFirst({ where: { shopId, status: { in: EN_COURS } }, select: { number: true } }),
      this.db.dispute.findFirst({ where: { shopId, status: { not: 'clos' } }, select: { order: { select: { number: true } } } }),
      this.db.payment.count({ where: { shopId, status: 'attente' } }),
      this.facturation.solde(shopId),
    ]);
    if (commande) throw new BadRequestException(`La commande ${commande.number} n’est pas terminée. Remettez-la ou annulez-la d’abord.`);
    if (livraison) throw new BadRequestException(`Une livraison est en cours (${livraison.number}). Attendez la fin ou annulez-la.`);
    if (litige) throw new BadRequestException(`Le client de la commande ${litige.order.number} attend une solution. Réglez ce problème d’abord.`);
    if (attente) throw new BadRequestException('Un de vos paiements est en cours de vérification. Réessayez après la réponse d’GalsenEAT.');
    if (compte.solde > 0) throw new BadRequestException(`Il reste ${compte.solde.toLocaleString('fr-FR').replace(/\s/g, ' ')} F de commissions à régler avant de supprimer la boutique.`);

    await this.db.$transaction(
      async (tx) => {
        const ici = { where: { shopId } };
        const ids = (await tx.employee.findMany({ ...ici, select: { id: true } })).map((x) => x.id);
        const publications = (await tx.post.findMany({ ...ici, select: { id: true } })).map((x) => x.id);
        await tx.report.deleteMany({ where: { targetId: { in: publications } } });
        await tx.accessRequest.deleteMany({ where: { kind: 'boutique', accountId: { in: ids } } });
        // Les achats restent dans l'historique des clients, sans les photos de la boutique.
        for (const o of await tx.marketOrder.findMany({ ...ici, select: { id: true, items: true } })) {
          await tx.marketOrder.update({ where: { id: o.id }, data: { items: JSON.stringify(json<Record<string, unknown>[]>(o.items, []).map((i) => ({ ...i, produit: null, photo: null }))) } });
        }
        await tx.review.deleteMany(ici);
        await tx.booking.deleteMany(ici);
        await tx.follow.deleteMany(ici);
        await tx.sponsorship.deleteMany(ici);
        await tx.post.deleteMany(ici);
        await tx.marketProduct.deleteMany(ici);
        await tx.variantStock.deleteMany(ici);
        await tx.syncRecord.deleteMany(ici);
        await tx.media.deleteMany(ici);
        await tx.activityLog.deleteMany(ici);
        await tx.courierLink.deleteMany(ici);
        await tx.delivery.updateMany({ ...ici, data: LIVRAISON_ANONYME });
        await tx.payment.updateMany({ ...ici, data: { employeeId: null } });
        await tx.device.deleteMany(ici);
        await tx.employee.deleteMany(ici);
        await tx.shop.update({
          where: { id: shopId },
          data: {
            code: `X-${shopId}`, slug: `supprimee-${shopId}`, name: 'Boutique supprimée', phone: null, address: null, city: null, description: null, logoUrl: null, coverUrl: null,
            marketEnabled: false, active: false, featured: false, subscriptionUntil: null, verifiedAt: null, verificationAskedAt: null, hours: null, closedDays: '[]', ratingSum: 0, ratingCount: 0, deletedAt: new Date(),
          },
        });
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
    try {
      rmSync(join(DOSSIER_MEDIAS, shopId), { recursive: true, force: true });
    } catch (err) {
      this.log.error(`Photos de ${shopId} non effacées : ${(err as Error).message}`);
    }
    await this.trace('Une boutique a supprimé son compte');
    return { ok: true };
  }
}
