import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { JournalService } from '../core/journal.service';
import { PrismaService } from '../core/prisma.service';

export const MOTIFS = ['nonrecu', 'nonconforme', 'abime', 'prix', 'comportement', 'autre'] as const;
export const SOLUTIONS = ['rembourse', 'echange', 'accord', 'refuse'] as const;
export const DECISIONS = ['rembourse', 'echange', 'accord', 'sans_suite'] as const;
const JOURS_APRES_REMISE = 7;
const JOURS_SANS_REMISE = 60;

const AVEC = { order: { select: { number: true, total: true, kind: true, status: true, createdAt: true } }, customer: { select: { name: true, phone: true } }, shop: { select: { id: true, name: true, phone: true } } } as const;
type Complet = Prisma.DisputeGetPayload<{ include: typeof AVEC }>;

/** Problème signalé par un client sur une commande : la boutique répond, GalsenEAT tranche si besoin. */
@Injectable()
export class LitigesService {
  constructor(private readonly db: PrismaService, private readonly journal: JournalService) {}

  /** Ce que voit le client dans sa commande. */
  async pourCommande(orderId: string) {
    const d = await this.db.dispute.findUnique({ where: { orderId } });
    return d && { id: d.id, motif: d.reason, texte: d.text, statut: d.status, reponse: d.reply, solution: d.solution, decision: d.decision, note: d.note, date: d.createdAt };
  }

  possible(o: { status: string; receivedAt: Date | null; statusAt: Date | null; createdAt: Date; startAt: Date | null }) {
    if (o.status === 'annulee' || (o.status === 'recue' && !o.receivedAt)) return false;
    const remise = o.receivedAt ?? (o.status === 'livree' ? o.statusAt ?? o.createdAt : null);
    const fin = remise ? remise.getTime() + JOURS_APRES_REMISE * 864e5 : Math.max(o.createdAt.getTime(), o.startAt?.getTime() ?? 0) + JOURS_SANS_REMISE * 864e5;
    return fin > Date.now();
  }

  async ouvrir(orderId: string, customerId: string, reason: string, text: string) {
    const o = await this.db.marketOrder.findFirst({ where: { id: orderId, customerId } });
    if (!o) throw new NotFoundException('Commande introuvable');
    if (o.status === 'annulee') throw new BadRequestException('Cette commande est annulée');
    if (o.status === 'recue' && !o.receivedAt) throw new BadRequestException('La boutique n’a pas encore répondu : vous pouvez annuler la commande');
    if (!this.possible(o)) throw new BadRequestException(`Un problème se signale dans les ${JOURS_APRES_REMISE} jours après la remise. Écrivez à GalsenEAT sur WhatsApp.`);
    if (await this.db.dispute.findUnique({ where: { orderId }, select: { id: true } })) throw new BadRequestException('Vous avez déjà signalé un problème sur cette commande');
    await this.db.dispute.create({ data: { orderId, shopId: o.shopId, customerId, reason, text: text.trim() } });
    await this.journal.ecrire({ shopId: o.shopId, action: 'commande.probleme', entity: 'orders', entityId: orderId, summary: `${o.number} · un client signale un problème` });
    return this.pourCommande(orderId);
  }

  /** Le client dit que c'est réglé. */
  async regle(orderId: string, customerId: string) {
    const { count } = await this.db.dispute.updateMany({ where: { orderId, customerId, status: { not: 'clos' } }, data: { status: 'clos', decision: 'regle', closedAt: new Date() } });
    if (!count) throw new BadRequestException('Ce problème est déjà clos');
    return this.pourCommande(orderId);
  }

  private fiche(d: Complet) {
    return {
      id: d.id, commande: { id: d.orderId, numero: d.order.number, total: d.order.total, genre: d.order.kind, statut: d.order.status, date: d.order.createdAt },
      client: { nom: d.customer.name, telephone: /^\d+$/.test(d.customer.phone) ? d.customer.phone : null }, boutique: d.shop,
      motif: d.reason, texte: d.text, statut: d.status, reponse: d.reply, solution: d.solution, reponduLe: d.repliedAt, decision: d.decision, note: d.note, closLe: d.closedAt, date: d.createdAt,
    };
  }

  async deBoutique(shopId: string) {
    const l = await this.db.dispute.findMany({ where: { shopId }, include: AVEC, orderBy: { createdAt: 'desc' }, take: 100 });
    return l.sort((a, b) => Number(a.status !== 'ouvert') - Number(b.status !== 'ouvert')).map((d) => this.fiche(d));
  }

  async repondre(shopId: string, employeeId: string, id: string, solution: string, texte: string) {
    const { count } = await this.db.dispute.updateMany({ where: { id, shopId, status: { not: 'clos' } }, data: { status: 'repondu', solution, reply: texte.trim(), repliedAt: new Date() } });
    if (!count) throw new BadRequestException('Ce problème est introuvable ou déjà clos');
    const d = await this.db.dispute.findUniqueOrThrow({ where: { id }, include: AVEC });
    await this.journal.ecrire({ shopId, employeeId, action: 'commande.probleme_reponse', entity: 'orders', entityId: d.orderId, summary: `${d.order.number} · réponse au client` });
    return this.fiche(d);
  }

  async pourAdmin(statut?: string) {
    const l = await this.db.dispute.findMany({ where: statut === 'clos' ? { status: 'clos' } : { status: { not: 'clos' } }, include: AVEC, orderBy: { createdAt: statut === 'clos' ? 'desc' : 'asc' }, take: 200 });
    const dues = new Set((await this.db.commission.findMany({ where: { id: { in: l.map((d) => d.orderId) }, status: 'due' }, select: { id: true } })).map((c) => c.id));
    return l.map((d) => ({ ...this.fiche(d), commissionDue: dues.has(d.orderId) }));
  }

  /** Décision d'GalsenEAT. Si la vente est défaite, la commission peut être annulée en même temps. */
  async trancher(id: string, decision: string, note: string, sansCommission: boolean) {
    const d = await this.db.dispute.findUnique({ where: { id }, include: AVEC });
    if (!d) throw new NotFoundException('Problème introuvable');
    await this.db.$transaction(async (tx) => {
      const { count } = await tx.dispute.updateMany({ where: { id, status: { not: 'clos' } }, data: { status: 'clos', decision, note: note.trim(), closedAt: new Date() } });
      if (!count) throw new BadRequestException('Ce problème est déjà clos');
      if (sansCommission) await tx.commission.updateMany({ where: { id: d.orderId, status: 'due' }, data: { status: 'annulee', reason: 'Problème signalé par le client' } });
    });
    await this.journal.ecrire({ shopId: d.shopId, action: 'commande.probleme_decision', entity: 'orders', entityId: d.orderId, summary: `${d.order.number} · décision d’GalsenEAT${sansCommission ? ', commission annulée' : ''}` });
    return d.order.number;
  }
}
