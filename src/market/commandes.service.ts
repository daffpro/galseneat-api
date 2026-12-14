import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Customer, MarketProduct, Prisma, Promotion, Shop } from '@prisma/client';
import { randomUUID } from 'crypto';
import { JournalService } from '../core/journal.service';
import { codeAleatoire, dakar, json } from '../core/outils';
import { PrismaService } from '../core/prisma.service';
import { FacturationService } from '../facturation/facturation.service';
import { EN_COURS, LivraisonService } from '../livraison/livraison.service';
import { Declinaison, Prix } from '../prix/prix.service';
import { ReservationService, heureDe, jourDe } from '../reservation/reservation.service';
import { SyncService } from '../sync/sync.service';

type Tx = Prisma.TransactionClient;
export interface NouvelleCommande {
  client: Customer;
  shop: Shop;
  lignes: { p: MarketProduct; v: Declinaison; tarif: Prix; qte: number; libelle?: string }[];
  remise: 'retrait' | 'livraison' | 'domicile';
  adresse: string | null;
  note?: string;
  code?: Promotion | null;
  /** Le code a déjà été décompté (panier de plusieurs boutiques). */
  codeReserve?: boolean;
  /** Déplacement chez le client, sans commission. */
  supplement?: number;
  /** Libellé de la ligne de supplément (« Déplacement » par défaut, « Livraison » pour une cuisine). */
  libelleSupplement?: string;
  /** Heure souhaitée par le client ; vide = dès que possible. */
  heure?: Date | null;
  reservation?: { kind: 'rdv' | 'location'; debut: Date; fin: Date; caution: number; controler: (tx: Tx, id: string) => Promise<void> };
  ip?: string;
}
/** Un rendez-vous ou une location s'annule jusqu'à la veille. */
/** Au-delà, les montants ne tiennent plus dans la base. */
const TOTAL_MAX = 1_000_000_000;
const DELAI_ANNULATION = 24 * 3600 * 1000;

/** Annulation et réception d'une commande Market, par le client ou par l'administration. */
@Injectable()
export class CommandesService {
  constructor(
    private readonly db: PrismaService,
    private readonly sync: SyncService,
    private readonly journal: JournalService,
    private readonly facturation: FacturationService,
    private readonly livraison: LivraisonService,
    private readonly agenda: ReservationService,
  ) {}

  /** Crée la commande chez la boutique (synchronisée avec son appli) et chez le client, en une seule fois. */
  async creer(c: NouvelleCommande) {
    const shopId = c.shop.id;
    const orderId = randomUUID();
    const r = c.reservation;
    const number = `${r ? (r.kind === 'rdv' ? 'R' : 'L') : 'M'}-${codeAleatoire(5, '23456789')}`;
    const supplement = c.supplement ?? 0;
    const total = c.lignes.reduce((s, l) => s + l.tarif.prix * l.qte, 0) + supplement;
    if (total > TOTAL_MAX) throw new BadRequestException('Montant trop élevé : commandez en plusieurs fois ou contactez la boutique');
    const discount = c.lignes.reduce((s, l) => s + (l.tarif.avant - l.tarif.prix) * l.qte, 0);
    const platformShare = c.lignes.reduce((s, l) => s + l.tarif.part * l.qte, 0);
    const promos = [...new Set(c.lignes.map((l) => l.tarif.promo?.name).filter(Boolean))].join(', ');
    const code = c.code && c.lignes.some((l) => l.tarif.promo?.id === c.code!.id) ? c.code : null;
    const note = [
      c.note?.trim(),
      promos ? `Promotion « ${promos} »` : '',
      platformShare ? `${platformShare.toLocaleString('fr-FR')} F pris en charge par GalsenEAT, déduits de votre commission` : '',
    ].filter(Boolean).join(' · ') || null;
    const items = c.lignes.map((l) => ({
      id: randomUUID(), produit: l.p.id, variante: l.v.id as string | null, label: l.p.name,
      variant_label: l.libelle || [l.v.size, l.v.color].filter(Boolean).join(' · ') || (r ? '' : 'Modèle unique'),
      qty: l.qte, price: l.tarif.prix, avant: l.tarif.avant > l.tarif.prix ? l.tarif.avant : null, photo: l.p.photoUrl,
    }));
    const moment = (d: Date) => `${jourDe(d)} ${heureDe(d)}:00`;
    await this.db.$transaction(async (tx) => {
      if (code && !c.codeReserve) {
        const { count } = await tx.promotion.updateMany({ where: { id: code.id, ...(code.maxUses === null ? {} : { uses: { lt: code.maxUses } }) }, data: { uses: { increment: 1 } } });
        if (!count) throw new BadRequestException('Ce code vient d’être épuisé');
      }
      // Le client de la place de marché devient (ou retrouve) une fiche client de la boutique.
      const fiches = await tx.syncRecord.findMany({ where: { shopId, table: 'customers', deleted: false } });
      const fiche = fiches.map((f) => json<Record<string, unknown>>(f.data, {})).find((f) => String(f.phone ?? '').replace(/\D/g, '').endsWith(c.client.phone));
      const customerId = (fiche?.id as string) ?? randomUUID();
      const donnees = {
        number, date: dakar(), due_date: r ? jourDe(r.debut) : c.heure ? jourDe(c.heure) : null, wanted_at: c.heure ? moment(c.heure) : null, customer_id: customerId, status: 'recue', delivery: c.remise, address: c.adresse,
        total, deposit: 0, deposit_method: null, note, sale_id: null, source: 'market', market_customer_id: c.client.id, updated_at: dakar(),
        ...(r ? { kind: r.kind, start_at: moment(r.debut), end_at: moment(r.fin), caution: r.caution, returned_at: null } : {}),
      };
      const lignes: { table: 'customers' | 'orders' | 'order_items' | 'order_events'; id: string; donnees: Record<string, unknown> }[] = [];
      if (!fiche) lignes.push({ table: 'customers', id: customerId, donnees: { name: c.client.name, phone: c.client.phone, address: c.client.address, note: 'Client de la place de marché', created_at: dakar() } });
      lignes.push({ table: 'orders', id: orderId, donnees });
      for (const it of items) lignes.push({ table: 'order_items', id: it.id, donnees: { order_id: orderId, variant_id: it.variante, label: it.label, variant_label: it.variant_label, qty: it.qty, price: it.price } });
      if (supplement) lignes.push({ table: 'order_items', id: randomUUID(), donnees: { order_id: orderId, variant_id: null, label: c.libelleSupplement ?? 'Déplacement', variant_label: '', qty: 1, price: supplement } });
      lignes.push({ table: 'order_events', id: randomUUID(), donnees: { order_id: orderId, status: 'recue', date: dakar(), note: r ? 'Demande passée sur la place de marché' : 'Commande passée sur la place de marché' } });
      // Cette écriture verrouille la boutique : le contrôle de l'agenda qui suit ne peut pas être doublé par un autre client.
      await this.sync.ecrireServeur(tx, shopId, lignes);
      if (r) {
        await r.controler(tx, orderId);
        await this.agenda.projeter(tx, shopId, orderId, donnees);
      }
      await tx.marketOrder.create({
        data: {
          id: orderId, number, shopId, customerId: c.client.id, status: 'recue', delivery: c.remise, address: c.adresse, note: c.note?.trim() || null, total, discount, platformShare,
          promo: code?.code ?? null, items: JSON.stringify(items), travelFee: supplement, wantedAt: c.heure ?? null,
          ...(r ? { kind: r.kind, startAt: r.debut, endAt: r.fin, caution: r.caution } : {}),
        },
      });
    });
    await this.journal.ecrire({ shopId, action: r ? 'reservation.market' : 'commande.market', entity: 'orders', entityId: orderId, summary: `${number} · ${c.client.name} · ${total} F${r ? ` · le ${jourDe(r.debut)}` : ''}`, ip: c.ip });
    return { id: orderId, numero: number, boutique: c.shop.name, total };
  }

  /** Recalcule les notes affichées d'un article et de sa boutique. */
  async notes(shopId: string, productId: string) {
    const de = async (where: Prisma.ReviewWhereInput) => {
      const a = await this.db.review.aggregate({ where: { ...where, hidden: false }, _sum: { stars: true }, _count: true });
      return { ratingSum: a._sum.stars ?? 0, ratingCount: a._count };
    };
    await this.db.marketProduct.updateMany({ where: { id: productId }, data: await de({ productId }) });
    await this.db.shop.update({ where: { id: shopId }, data: await de({ shopId }) });
  }

  async annuler(id: string, note: string, par: 'client' | 'admin' | 'delai') {
    const o = await this.db.marketOrder.findUnique({ where: { id } });
    if (!o) throw new NotFoundException('Commande introuvable');
    if (o.status === 'annulee') throw new BadRequestException('Cette commande est déjà annulée');
    if (par === 'delai' && (o.status !== 'recue' || o.receivedAt)) throw new BadRequestException('La boutique a répondu');
    if (par === 'client' && o.startAt && o.status !== 'recue' && o.startAt.getTime() < Date.now() + DELAI_ANNULATION) throw new BadRequestException('À moins de 24 h, contactez la boutique pour annuler');
    if (par === 'client' && !o.startAt && (o.status !== 'recue' || o.receivedAt)) throw new BadRequestException('La boutique prépare déjà la commande : contactez-la pour l’annuler');
    if (o.status === 'livree' || o.receivedAt) throw new BadRequestException('Cette commande a été remise : annulez plutôt sa commission');
    for (const d of await this.db.delivery.findMany({ where: { marketOrderId: id, status: { in: EN_COURS } }, select: { id: true } })) {
      await this.livraison.passer(d.id, EN_COURS, { status: 'annulee', endedAt: new Date() });
    }
    const rec = await this.db.syncRecord.findUnique({ where: { shopId_table_id: { shopId: o.shopId, table: 'orders', id } } });
    await this.db.$transaction(async (tx) => {
      // Deux annulations au même instant, ou une annulation pendant la remise : une seule passe.
      const { count } = await tx.marketOrder.updateMany({ where: { id, status: o.status, receivedAt: null }, data: { status: 'annulee', statusAt: new Date(), cancelledBy: par } });
      if (!count) throw new BadRequestException('Cette commande vient de changer : actualisez');
      await this.sync.ecrireServeur(tx, o.shopId, [
        { table: 'orders', id, donnees: { ...json<Record<string, unknown>>(rec?.data, {}), status: 'annulee', updated_at: dakar() } },
        { table: 'order_events', id: randomUUID(), donnees: { order_id: id, status: 'annulee', date: dakar(), note } },
      ]);
      await tx.booking.deleteMany({ where: { orderId: id } });
      // Un panier de plusieurs boutiques n'a utilisé le code qu'une fois : il est rendu avec la dernière commande annulée.
      if (o.promo && !(await tx.marketOrder.count({ where: { customerId: o.customerId, promo: o.promo, status: { not: 'annulee' } } }))) await tx.promotion.updateMany({ where: { code: o.promo, uses: { gt: 0 } }, data: { uses: { decrement: 1 } } });
    });
    await this.journal.ecrire({ shopId: o.shopId, action: 'commande.market_annulee', entityId: id, summary: `${o.number} · ${note}` });
    return o;
  }

  /**
   * La commande est bien arrivée. La commission devient due même si la boutique a oublié de la marquer « remise » ;
   * l'état de la commande dans la boutique ne change pas (elle doit encore créer la facture).
   */
  async confirmer(id: string, note: string) {
    const o = await this.db.marketOrder.findUnique({ where: { id } });
    if (!o) throw new NotFoundException('Commande introuvable');
    if (o.status === 'annulee') throw new BadRequestException('Cette commande a été annulée');
    if (o.receivedAt) return o;
    if (o.startAt && o.startAt > new Date()) throw new BadRequestException(o.kind === 'rdv' ? 'Le rendez-vous n’a pas encore eu lieu' : 'La location n’a pas encore commencé');
    await this.db.$transaction(async (tx) => {
      const { count } = await tx.marketOrder.updateMany({ where: { id, receivedAt: null }, data: { receivedAt: new Date() } });
      if (!count) return;
      await this.facturation.commission(tx, o);
      await this.sync.ecrireServeur(tx, o.shopId, [{ table: 'order_events', id: randomUUID(), donnees: { order_id: id, status: o.status, date: dakar(), note } }]);
    });
    await this.journal.ecrire({ shopId: o.shopId, action: 'commande.market_recue', entity: 'orders', entityId: id, summary: `${o.number} · ${note}` });
    return o;
  }
}
