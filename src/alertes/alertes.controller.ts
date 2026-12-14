import { Controller, Get, Headers, HttpCode, Post, Query, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Acteur, Client, Moi, MoiClient, PourClient, Public, SansAbonnement, Veilleur } from '../core/auth.guard';
import { PrismaService } from '../core/prisma.service';

interface Alerte { id: string; titre: string; texte: string; date: Date }
const fcfa = (n: number) => `${n.toLocaleString('fr-FR').replace(/\s/g, ' ')} F`;
const UN_JOUR = 864e5;

/**
 * Ce que le téléphone demande de temps en temps, appli fermée, pour prévenir d'une commande.
 * Il utilise un jeton qui ne sert qu'à cela : s'il fuite, il ne permet ni de lire ni de modifier la boutique.
 */
@Controller('alertes')
export class AlertesController {
  constructor(private readonly db: PrismaService, private readonly jwt: JwtService) {}

  private signer(v: Veilleur) {
    return this.jwt.signAsync(v, { expiresIn: '90d' });
  }

  @SansAbonnement()
  @HttpCode(200)
  @Post('boutique')
  async pourBoutique(@Moi() a: Acteur) {
    return { jeton: await this.signer({ t: 'alertes', de: 'staff', sub: a.sub, v: a.v }) };
  }

  @PourClient()
  @HttpCode(200)
  @Post('client')
  async pourClient(@MoiClient() k: Client) {
    return { jeton: await this.signer({ t: 'alertes', de: 'client', sub: k.sub, v: k.v }) };
  }

  @Public()
  @Get()
  async lire(@Headers('authorization') entete = '', @Query('depuis') depuis = '') {
    let k: Veilleur;
    try {
      k = await this.jwt.verifyAsync<Veilleur>(entete.replace(/^Bearer /, ''));
    } catch {
      throw new UnauthorizedException('Session expirée');
    }
    if (k.t !== 'alertes') throw new UnauthorizedException('Session expirée');
    const maintenant = new Date();
    const d = new Date(depuis);
    // Au premier passage on ne raconte pas le passé ; après une longue absence, seulement la dernière journée.
    const debut = Number.isNaN(d.getTime()) ? maintenant : new Date(Math.max(d.getTime(), maintenant.getTime() - UN_JOUR));
    const l = await (k.de === 'staff' ? this.boutique(k, debut) : this.client(k, debut));
    return { maintenant: maintenant.toISOString(), alertes: l.sort((a, b) => a.date.getTime() - b.date.getTime()).slice(-10) };
  }

  private async boutique(k: Veilleur, gt: Date): Promise<Alerte[]> {
    const e = await this.db.employee.findUnique({ where: { id: k.sub }, select: { active: true, tokenVersion: true, shopId: true, shop: { select: { active: true } } } });
    if (!e?.active || !e.shop.active || e.tokenVersion !== k.v) throw new UnauthorizedException('Accès retiré');
    const l = await this.db.marketOrder.findMany({
      where: { shopId: e.shopId, OR: [{ createdAt: { gt }, status: 'recue' }, { remindedAt: { gt }, status: 'recue' }, { statusAt: { gt }, cancelledBy: { not: null }, status: 'annulee' }] },
      include: { customer: { select: { name: true } } }, orderBy: { createdAt: 'desc' }, take: 30,
    });
    const problemes = await this.db.dispute.findMany({ where: { shopId: e.shopId, OR: [{ createdAt: { gt }, status: 'ouvert' }, { closedAt: { gt }, note: { not: null } }] }, include: { order: { select: { number: true } } }, take: 10 });
    const p: Alerte[] = problemes.map((d) => (d.status === 'clos'
      ? { id: `probleme-${d.id}`, titre: 'Décision d’GalsenEAT', texte: `Commande ${d.order.number} : ${d.note}`, date: d.closedAt! }
      : { id: `probleme-${d.id}`, titre: 'Un client signale un problème', texte: `Commande ${d.order.number}. Répondez-lui depuis Commandes.`, date: d.createdAt }));
    return [...p, ...l.map((o) => {
      const quoi = o.kind === 'rdv' ? 'rendez-vous' : o.kind === 'location' ? 'location' : 'commande';
      const texte = `${o.customer.name.split(' ')[0]}, ${fcfa(o.total)} (${o.number})`;
      if (o.status === 'annulee') return { id: `${o.id}:annulee`, titre: `${quoi === 'rendez-vous' ? 'Rendez-vous annulé' : quoi === 'location' ? 'Location annulée' : 'Commande annulée'}${o.cancelledBy === 'delai' ? ' faute de réponse' : ''}`, texte, date: o.statusAt! };
      if (o.remindedAt && o.remindedAt > gt && o.createdAt <= gt) return { id: `${o.id}:relance`, titre: 'Un client attend votre réponse', texte: `${texte}. Répondez avant l’annulation automatique.`, date: o.remindedAt };
      return { id: `${o.id}:recue`, titre: quoi === 'rendez-vous' ? 'Nouveau rendez-vous à confirmer' : `Nouvelle ${quoi}`, texte, date: o.createdAt };
    })];
  }

  private async client(k: Veilleur, gt: Date): Promise<Alerte[]> {
    const c = await this.db.customer.findUnique({ where: { id: k.sub }, select: { active: true, tokenVersion: true } });
    if (!c?.active || c.tokenVersion !== k.v) throw new UnauthorizedException('Session expirée');
    const l = await this.db.marketOrder.findMany({ where: { customerId: k.sub, statusAt: { gt }, NOT: { cancelledBy: 'client' } }, include: { shop: { select: { name: true } } }, orderBy: { statusAt: 'desc' }, take: 30 });
    const titre = (o: (typeof l)[number]) => {
      if (o.status === 'annulee') return o.kind === 'rdv' ? 'Rendez-vous annulé' : o.kind === 'location' ? 'Location annulée' : 'Commande annulée';
      if (o.kind !== 'article') return o.status === 'livree' ? 'Comment ça s’est passé ?' : o.kind === 'rdv' ? 'Rendez-vous confirmé' : 'Location confirmée';
      return o.status === 'preparation' ? 'Commande en préparation' : o.status === 'prete' ? 'Commande prête' : 'Commande remise';
    };
    const r: Alerte[] = l.filter((o) => o.status !== 'recue').map((o) => ({ id: `${o.id}:${o.status}`, titre: titre(o), texte: `${o.shop.name} (${o.number})${o.cancelledBy === 'delai' ? '. La boutique n’a pas répondu à temps, vous n’avez rien à payer.' : ''}`, date: o.statusAt! }));
    const routes = await this.db.delivery.findMany({ where: { startedAt: { gt }, status: 'enroute', marketOrderId: { in: (await this.db.marketOrder.findMany({ where: { customerId: k.sub, status: { notIn: ['livree', 'annulee'] } }, select: { id: true } })).map((o) => o.id) } }, include: { shop: { select: { name: true } } } });
    const problemes = await this.db.dispute.findMany({ where: { customerId: k.sub, OR: [{ repliedAt: { gt }, status: 'repondu' }, { closedAt: { gt }, note: { not: null } }] }, include: { order: { select: { number: true } }, shop: { select: { name: true } } }, take: 10 });
    const p: Alerte[] = problemes.map((d) => (d.status === 'clos'
      ? { id: `probleme-${d.id}`, titre: 'Décision d’GalsenEAT', texte: `Commande ${d.order.number} : ${d.note}`, date: d.closedAt! }
      : { id: `probleme-${d.id}`, titre: 'La boutique vous a répondu', texte: `${d.shop.name}, commande ${d.order.number}`, date: d.repliedAt! }));
    return [...r, ...p, ...routes.map((x) => ({ id: `${x.id}:enroute`, titre: 'Votre livreur est en route', texte: `${x.shop.name} (${x.number})`, date: x.startedAt! }))];
  }
}
