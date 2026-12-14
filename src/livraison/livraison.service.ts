import { BadRequestException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { Courier, Delivery, Prisma } from '@prisma/client';
import { randomBytes, randomInt, randomUUID } from 'crypto';
import { JournalService } from '../core/journal.service';
import { dakar, json } from '../core/outils';
import { PrismaService } from '../core/prisma.service';
import { FacturationService, MESSAGES_PACK, pack } from '../facturation/facturation.service';
import { SyncService } from '../sync/sync.service';

/** Une mission est « en cours » tant qu'elle n'est ni remise, ni ratée, ni refusée, ni annulée. */
export const EN_COURS = ['assignee', 'acceptee', 'enroute'];
export const VEHICULES = ['moto', 'voiture', 'velo', 'pied'] as const;
const ESSAIS_CODE = 5;
/** Au-delà, la position est trop vieille pour être montrée comme « en direct ». */
const POSITION_MAX_MS = 10 * 60_000;

/** Heure de Dakar (UTC) au format de l'appli. */

export type Mission = Delivery & { courier: Courier | null };

@Injectable()
export class LivraisonService {
  constructor(
    private readonly db: PrismaService, private readonly sync: SyncService,
    private readonly facturation: FacturationService, private readonly journal: JournalService,
  ) {}

  /** Les livraisons font partie du Pack 2. */
  async exigerAbonnement(shopId: string) {
    const s = await this.db.shop.findUniqueOrThrow({ where: { id: shopId }, select: { subscriptionUntil: true, plan: true } });
    if (pack(s) < 2) throw new HttpException(MESSAGES_PACK[2], 402);
  }

  /** Position du livreur, seulement pendant la mission et si elle est récente. */
  position(d: Mission, etats: string[]) {
    const c = d.courier;
    if (!c || !etats.includes(d.status) || c.lat == null || c.lng == null || !c.positionAt) return null;
    if (Date.now() - c.positionAt.getTime() > POSITION_MAX_MS) return null;
    return { lat: c.lat, lng: c.lng, precision: c.accuracy, date: c.positionAt };
  }

  private etapes(d: Delivery) {
    return { creee: d.createdAt, acceptee: d.acceptedAt, depart: d.startedAt, fin: d.endedAt };
  }

  /** Vue de la boutique. Le code n'y figure pas : seul le client le donne au livreur. */
  pourBoutique(d: Mission) {
    return {
      id: d.id, commande: d.orderId, numero: d.number, statut: d.status, motif: d.reason, client: d.customerName, telephone: d.customerPhone,
      adresse: d.address, note: d.note, aEncaisser: d.toCollect, frais: d.fee, articles: json(d.items, []), codeVerifie: d.codeOk, suivi: d.token,
      market: !!d.marketOrderId, etapes: this.etapes(d),
      livreur: d.courier ? { id: d.courier.id, nom: d.courier.name, telephone: d.courier.phone, vehicule: d.courier.vehicle } : null,
      position: this.position(d, ['acceptee', 'enroute']),
    };
  }

  /** Vue du client : le livreur, son numéro et le code, seulement quand ils lui servent. */
  pourClient(d: Mission) {
    const actif = ['acceptee', 'enroute'].includes(d.status);
    return {
      statut: d.status, etapes: this.etapes(d), aEncaisser: d.toCollect + d.fee,
      code: actif ? d.code : null,
      livreur: d.courier && (actif || d.status === 'livree') ? { nom: d.courier.name, telephone: actif ? d.courier.phone : null, vehicule: d.courier.vehicle } : null,
      position: this.position(d, ['enroute']),
    };
  }

  async pourCommande(orderId: string) {
    const d = await this.db.delivery.findFirst({ where: { marketOrderId: orderId, status: { in: [...EN_COURS, 'livree'] } }, include: { courier: true }, orderBy: { createdAt: 'desc' } });
    return d ? this.pourClient(d) : null;
  }

  async confier(shopId: string, b: { commande: string; livreur: string; numero: string; client: string; telephone: string; adresse: string; note?: string; aEncaisser: number; frais?: number; articles?: { label: string; qte: number }[] }) {
    await this.exigerAbonnement(shopId);
    const lien = await this.db.courierLink.findFirst({ where: { shopId, courierId: b.livreur, status: 'actif', courier: { active: true } } });
    if (!lien) throw new BadRequestException('Ce livreur ne travaille pas avec votre boutique');
    const market = await this.db.marketOrder.findFirst({ where: { id: b.commande, shopId }, include: { customer: true } });
    if (market && (market.status === 'annulee' || market.status === 'livree' || market.receivedAt)) throw new BadRequestException('Cette commande est déjà terminée');
    return this.db.$transaction(async (tx) => {
      if (await tx.delivery.findFirst({ where: { shopId, orderId: b.commande, status: { in: EN_COURS } } })) throw new BadRequestException('Cette commande a déjà une livraison en cours');
      return tx.delivery.create({
        data: {
          shopId, courierId: b.livreur, orderId: b.commande, marketOrderId: market?.id, number: market?.number ?? b.numero.trim(),
          customerName: market?.customer.name ?? b.client.trim(), customerPhone: market?.customer.phone ?? b.telephone,
          address: b.adresse.trim(), note: b.note?.trim() || null, toCollect: b.aEncaisser, fee: b.frais ?? 0,
          items: JSON.stringify(market ? json<{ label: string; qty: number }[]>(market.items, []).map((i) => ({ label: i.label, qte: i.qty })) : b.articles ?? []),
          code: String(randomInt(1000, 10000)), token: randomBytes(16).toString('hex'),
        },
        include: { courier: true },
      });
    });
  }

  /** Change l'état d'une mission si elle est encore dans un des états attendus (deux appuis ne comptent qu'une fois). */
  async passer(id: string, depuis: string[], data: Prisma.DeliveryUncheckedUpdateManyInput) {
    const { count } = await this.db.delivery.updateMany({ where: { id, status: { in: depuis } }, data });
    if (!count) throw new BadRequestException('Cette mission a déjà changé d’état : actualisez');
    const d = await this.db.delivery.findUniqueOrThrow({ where: { id }, include: { courier: true } });
    // Dernière mission finie : la position du livreur est effacée, comme l'annonce la politique de confidentialité.
    if (data.endedAt && d.courierId && !(await this.db.delivery.count({ where: { courierId: d.courierId, status: { in: ['acceptee', 'enroute'] } } }))) {
      await this.db.courier.update({ where: { id: d.courierId }, data: { lat: null, lng: null, accuracy: null, positionAt: null } });
    }
    return d;
  }

  /** Étape visible dans l'historique de la commande, chez la boutique et chez le client Market. */
  async tracer(d: Mission, note: string, action: string) {
    const rec = await this.db.syncRecord.findUnique({ where: { shopId_table_id: { shopId: d.shopId, table: 'orders', id: d.orderId } } });
    if (rec) {
      const status = String(json<Record<string, unknown>>(rec.data, {}).status ?? 'prete');
      await this.db.$transaction((tx) => this.sync.ecrireServeur(tx, d.shopId, [{ table: 'order_events', id: randomUUID(), donnees: { order_id: d.orderId, status, date: dakar(), note } }]));
    }
    await this.journal.ecrire({ shopId: d.shopId, action, entity: 'orders', entityId: d.orderId, summary: `${d.number} · ${note}` });
  }

  /** Remise au client, prouvée par le code qu'il donne ; sans code, la boutique voit que la remise n'est pas prouvée. */
  async livrer(d: Mission, code?: string) {
    let prouvee = false;
    if (code) {
      // L'essai est compté avant la comparaison : des envois simultanés ne donnent pas d'essais en plus.
      const { count } = await this.db.delivery.updateMany({ where: { id: d.id, codeTries: { lt: ESSAIS_CODE } }, data: { codeTries: { increment: 1 } } });
      if (!count) throw new HttpException('Trop d’essais : remettez la commande sans code, la boutique vérifiera.', 429);
      if (code !== d.code) throw new BadRequestException('Ce code ne correspond pas à celui du client');
      prouvee = true;
    }
    const m = await this.passer(d.id, ['enroute'], { status: 'livree', endedAt: new Date(), codeOk: prouvee });
    if (prouvee && m.marketOrderId) {
      // Le code vaut confirmation de réception par le client : même effet que son bouton dans Market.
      await this.db.$transaction(async (tx) => {
        const { count } = await tx.marketOrder.updateMany({ where: { id: m.marketOrderId!, receivedAt: null, status: { not: 'annulee' } }, data: { receivedAt: new Date() } });
        if (count) await this.facturation.commission(tx, await tx.marketOrder.findUniqueOrThrow({ where: { id: m.marketOrderId! } }));
      });
    }
    await this.tracer(m, prouvee ? `Remise au client par ${m.courier?.name}, code vérifié` : `Remise déclarée par ${m.courier?.name}, sans code du client`, 'livraison.livree');
    return m;
  }

  async trouver(id: string, filtre: Prisma.DeliveryWhereInput): Promise<Mission> {
    const d = await this.db.delivery.findFirst({ where: { id, ...filtre }, include: { courier: true } });
    if (!d) throw new NotFoundException('Mission introuvable');
    return d;
  }
}
