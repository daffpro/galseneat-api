import { BadRequestException, ConflictException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { Payment, Prisma } from '@prisma/client';
import { JournalService } from '../core/journal.service';
import { PrismaService } from '../core/prisma.service';
import { PrixService } from '../prix/prix.service';

type Tx = Prisma.TransactionClient;
type Demande = { type: 'abonnement' | 'commission' | 'sponsor'; mois?: number; pack?: number; jours?: number; publication?: string; montant?: number; moyen: string; reference?: string };

/**
 * Tarifs de la plateforme. Ces valeurs sont celles de départ : l'administration les change dans `Setting` (clés `tarif.*`).
 * `mensuel`, `pack2`, `pack3` : prix par mois des Packs 1, 2 et 3, en F. `commission` : % des ventes Market. `jourReglement` : les commissions d'un mois se règlent
 * au plus tard ce jour du mois suivant. `ventesTop` : ventes remises pour le badge « Top vendeur ». `equipe` : membres compris.
 * `sponsorJour` : prix d'un jour en haut du fil pour une publication.
 */
export const TARIFS = { mensuel: 2500, pack2: 5000, pack3: 10000, commission: 10, jourReglement: 10, ventesTop: 20, equipe: 5, sponsorJour: 500 };
export type Tarifs = typeof TARIFS;

export type Badge = 'verifie' | 'pro' | 'top';
export const MOYENS_DECLARES = ['wave', 'om', 'especes'] as const;
export const REGLAGES = ['wave', 'om', 'waveLien', 'whatsapp', 'appPro', 'appMarket', 'appLivreur'] as const;
export const DUREES_SPONSOR = [3, 7, 14, 30];
const WHATSAPP_DEFAUT = '766117023';

/** À ajouter au `select` d'une boutique pour calculer ses badges. */
export const CHAMPS_BADGES = {
  subscriptionUntil: true, trialUntil: true, verifiedAt: true, plan: true, _count: { select: { commissions: { where: { status: 'due' } } } },
} as const;

export const abonne = (s: { subscriptionUntil: Date | null }) => !!s.subscriptionUntil && s.subscriptionUntil.getTime() > Date.now();
/** Accès ouvert par le mois d'essai, pas encore par un paiement : tout Pro fonctionne, mais sans le badge. */
export const enEssai = (s: { subscriptionUntil: Date | null; trialUntil?: Date | null }) =>
  abonne(s) && !!s.trialUntil && s.subscriptionUntil!.getTime() <= s.trialUntil.getTime();
export const DUREE_ESSAI_MOIS = 1;

/**
 * Les packs. Sans pack : l'appli du téléphone, gratuite, données sur le téléphone.
 * 1 : données en ligne (sauvegarde, synchronisation, Pro web) et vente sur GalsenEAT Market.
 * 2 : le Pack 1, plus l'équipe et les livreurs. 3 : le Pack 2, plus le badge Vérifié (accordé après contrôle par GalsenEAT).
 */
export const PACKS = [1, 2, 3] as const;
export const PACK_ESSAI = 2;
export const NOMS_PACKS: Record<number, string> = { 0: 'Sans pack', 1: 'Pack 1', 2: 'Pack 2', 3: 'Pack 3' };
/** Pack en cours : 0 si l'abonnement est terminé. Une ancienne boutique abonnée sans pack noté a le Pack 1. */
export const pack = (s: { subscriptionUntil: Date | null; plan?: number | null }) => (abonne(s) ? Math.min(3, Math.max(1, s.plan ?? 1)) : 0);
/** Vendre sur le Market : un pack, ou le délai laissé aux boutiques qui vendaient avant les packs. */
export const accesMarket = (s: { subscriptionUntil: Date | null; marketGraceUntil?: Date | null }) => abonne(s) || (!!s.marketGraceUntil && s.marketGraceUntil.getTime() > Date.now());
export const prixDeBase = (t: Tarifs, k: number) => (k === 3 ? t.pack3 : k === 2 ? t.pack2 : t.mensuel);
export const MESSAGES_PACK: Record<number, string> = {
  1: 'Cette fonction fait partie du Pack 1 : données en ligne et vente sur GalsenEAT Market.',
  2: 'L’équipe et les livreurs font partie du Pack 2.',
  3: 'Le badge Vérifié fait partie du Pack 3.',
};

/** Met en pause les vitrines sans pack, et rouvre celles qui en ont de nouveau un. Appelé par la veille et après chaque paiement. */
export async function vitrinesSelonPack(db: { shop: { updateMany: (a: any) => Promise<{ count: number }> } }) {
  const now = new Date();
  const sansAbonnement = { OR: [{ subscriptionUntil: null }, { subscriptionUntil: { lte: now } }] };
  const sansDelai = { OR: [{ marketGraceUntil: null }, { marketGraceUntil: { lte: now } }] };
  const pause = await db.shop.updateMany({ where: { marketPaused: false, AND: [sansAbonnement, sansDelai] }, data: { marketPaused: true } });
  const reprise = await db.shop.updateMany({ where: { marketPaused: true, OR: [{ subscriptionUntil: { gt: now } }, { marketGraceUntil: { gt: now } }] }, data: { marketPaused: false } });
  return { pause: pause.count, reprise: reprise.count };
}

export function badges(s: { subscriptionUntil: Date | null; trialUntil?: Date | null; verifiedAt: Date | null; plan?: number | null; _count: { commissions: number } }): Badge[] {
  const b: Badge[] = [];
  // Le contrôle reste acquis ; le badge ne s'affiche qu'avec le Pack 3 en cours.
  if (s.verifiedAt && pack(s) >= 3) b.push('verifie');
  if (abonne(s) && !enEssai(s)) b.push('pro');
  if (s._count.commissions >= TARIFS.ventesTop) b.push('top');
  return b;
}

/** Ajoute des mois de calendrier (31 janvier + 1 mois = 28 février, pas 3 mars). */
export function ajouterMois(d: Date, mois: number): Date {
  const r = new Date(d);
  const jour = r.getUTCDate();
  r.setUTCDate(1);
  r.setUTCMonth(r.getUTCMonth() + mois);
  r.setUTCDate(Math.min(jour, new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate()));
  return r;
}

/** Les commissions créées avant cette date devraient déjà être réglées. */
export function limiteRetard(d = new Date()): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (d.getUTCDate() > TARIFS.jourReglement ? 0 : 1), 1));
}

const libelle = (p: { kind: string; months: number; days: number; amount: number; plan?: number }) =>
  p.kind === 'sponsor' ? `Publication sponsorisée ${p.days} jours · ${p.amount} F` : p.kind === 'abonnement' ? `${NOMS_PACKS[p.plan || 1]} ${p.months} mois · ${p.amount} F` : `Commissions · ${p.amount} F`;

@Injectable()
export class FacturationService implements OnModuleInit {
  private luLe = 0;
  constructor(private readonly db: PrismaService, private readonly journal: JournalService, private readonly prix: PrixService) {}

  async onModuleInit() {
    await this.tarifs().catch(() => undefined);
    await this.passerAuxPacks().catch(() => undefined);
  }

  /**
   * Une seule fois, à l'arrivée des packs (13 décembre 2026) : les boutiques abonnées gardent ce qu'elles avaient
   * (équipe et livreurs, soit le Pack 2) jusqu'à la fin de la période payée ; celles qui vendaient sur le Market
   * sans abonnement gardent leur vitrine 30 jours.
   */
  async passerAuxPacks() {
    const cle = 'migration.packs';
    if (await this.db.setting.findUnique({ where: { key: cle } })) return;
    await this.db.setting.create({ data: { key: cle, value: new Date().toISOString() } });
    await this.db.shop.updateMany({ where: { plan: 0, subscriptionUntil: { not: null } }, data: { plan: PACK_ESSAI } });
    const fin = new Date(Date.now() + 30 * 864e5);
    await this.db.shop.updateMany({ where: { marketEnabled: true, OR: [{ subscriptionUntil: null }, { subscriptionUntil: { lte: new Date() } }] }, data: { marketGraceUntil: fin } });
  }

  /** Prix d'un pack pour cette boutique, promotions comprises. */
  async prixPack(k: number, propre: number | null) {
    return this.prix.mensuel(prixDeBase(await this.tarifs(), k), propre, k);
  }

  /** Tarifs à jour (relus au plus toutes les 10 s : plusieurs processus peuvent tourner en production). */
  async tarifs(force = false): Promise<Tarifs> {
    if (force || Date.now() - this.luLe > 10_000) {
      for (const r of await this.db.setting.findMany({ where: { key: { startsWith: 'tarif.' } } })) {
        const cle = r.key.slice(6) as keyof Tarifs;
        if (cle in TARIFS && Number.isInteger(Number(r.value))) TARIFS[cle] = Number(r.value);
      }
      this.luLe = Date.now();
    }
    return TARIFS;
  }

  async majTarifs(t: Partial<Tarifs>) {
    for (const [cle, v] of Object.entries(t)) {
      if (v === undefined || !(cle in TARIFS)) continue;
      const value = String(v);
      await this.db.setting.upsert({ where: { key: `tarif.${cle}` }, create: { key: `tarif.${cle}`, value }, update: { value } });
    }
    return this.tarifs(true);
  }

  // ───────────── Commissions
  /** Enregistre la commission d'une commande remise. Sans effet si elle existe déjà (même annulée). */
  async commission(tx: Tx, o: { id: string; shopId: string; number: string; total: number; platformShare: number; travelFee: number }) {
    // Le déplacement d'un service à domicile est un remboursement de frais : pas de commission dessus.
    const base = o.total - o.travelFee;
    const { commission } = await this.tarifs();
    const propre = await tx.shop.findUniqueOrThrow({ where: { id: o.shopId }, select: { commissionRate: true } });
    const rate = propre.commissionRate ?? commission;
    // La part des promotions payée par GalsenEAT revient à la boutique en moins sur sa commission.
    await tx.commission.upsert({
      where: { id: o.id },
      create: { id: o.id, shopId: o.shopId, number: o.number, base, rate, amount: Math.round((base * rate) / 100) - o.platformShare, credit: o.platformShare },
      update: {},
    });
  }

  async solde(shopId: string) {
    await this.tarifs();
    const [dues, anciennes, payees, attente] = await Promise.all([
      this.db.commission.aggregate({ where: { shopId, status: 'due' }, _sum: { amount: true, base: true }, _count: true }),
      this.db.commission.aggregate({ where: { shopId, status: 'due', createdAt: { lt: limiteRetard() } }, _sum: { amount: true } }),
      this.db.payment.aggregate({ where: { shopId, kind: 'commission', status: 'valide' }, _sum: { amount: true } }),
      this.db.payment.aggregate({ where: { shopId, kind: 'commission', status: 'attente' }, _sum: { amount: true } }),
    ]);
    const total = dues._sum.amount ?? 0;
    const paye = payees._sum.amount ?? 0;
    return {
      ventes: dues._count,
      chiffre: dues._sum.base ?? 0,
      total,
      paye,
      enVerification: attente._sum.amount ?? 0,
      solde: total - paye,
      enRetard: Math.max(0, (anciennes._sum.amount ?? 0) - paye),
    };
  }

  // ───────────── Mois d'essai
  /** Un mois de Pro offert, une seule fois, aux boutiques jamais abonnées. Rien n'est prélevé à la fin : l'accès s'arrête simplement. */
  async commencerEssai(shopId: string, employeeId: string) {
    const fin = ajouterMois(new Date(), DUREE_ESSAI_MOIS);
    const { count } = await this.db.shop.updateMany({ where: { id: shopId, trialUntil: null, subscriptionUntil: null }, data: { trialUntil: fin, subscriptionUntil: fin, plan: PACK_ESSAI, marketPaused: false } });
    if (!count) {
      const s = await this.db.shop.findUniqueOrThrow({ where: { id: shopId }, select: { trialUntil: true } });
      throw new BadRequestException(s.trialUntil ? 'Le mois d’essai a déjà été utilisé pour cette boutique.' : 'Votre boutique a déjà un abonnement : l’essai est réservé aux nouvelles boutiques.');
    }
    await this.journal.ecrire({ shopId, employeeId, action: 'facturation.essai', summary: `Mois d’essai gratuit commencé, jusqu’au ${fin.toISOString().slice(0, 10)}` });
    return { jusquau: fin };
  }

  // ───────────── Réglages
  async reglages(): Promise<Record<(typeof REGLAGES)[number], string>> {
    const l = await this.db.setting.findMany({ where: { key: { in: [...REGLAGES] } } });
    const v = Object.fromEntries(l.map((x) => [x.key, x.value])) as Record<string, string | undefined>;
    return { wave: v.wave ?? '', om: v.om ?? '', waveLien: v.waveLien ?? '', whatsapp: v.whatsapp || WHATSAPP_DEFAUT, appPro: v.appPro ?? '', appMarket: v.appMarket ?? '', appLivreur: v.appLivreur ?? '' };
  }

  // ───────────── État complet d'une boutique
  async etat(shopId: string) {
    const [s, commission, commissions, paiements, moyens] = await Promise.all([
      this.db.shop.findUniqueOrThrow({
        where: { id: shopId },
        select: { ...CHAMPS_BADGES, verificationAskedAt: true, marketSuspended: true, marketEnabled: true, marketGraceUntil: true, marketPaused: true, commissionRate: true, monthlyPrice: true, teamLimit: true },
      }),
      this.solde(shopId),
      this.db.commission.findMany({ where: { shopId }, orderBy: { createdAt: 'desc' }, take: 100 }),
      this.db.payment.findMany({ where: { shopId }, orderBy: { createdAt: 'desc' }, take: 50 }),
      this.reglages(),
    ]);
    const t = await this.tarifs();
    const mensuel = await this.prixPack(1, s.monthlyPrice);
    const packs = await Promise.all(PACKS.map(async (k) => ({ numero: k, ...(await this.prixPack(k, s.monthlyPrice)) })));
    return {
      packs,
      tarifs: {
        mensuel: mensuel.prix, mensuelAvant: mensuel.avant, promo: mensuel.promo, commission: s.commissionRate ?? t.commission,
        jourReglement: t.jourReglement, ventesTop: t.ventesTop, equipe: s.teamLimit, sponsorJour: t.sponsorJour,
      },
      badges: badges(s),
      abonnement: { actif: abonne(s), jusquau: s.subscriptionUntil, pack: pack(s) },
      essai: { possible: !s.trialUntil && !s.subscriptionUntil, enCours: enEssai(s), jusquau: s.trialUntil, mois: DUREE_ESSAI_MOIS },
      verification: { verifiee: !!s.verifiedAt, demandee: s.verificationAskedAt },
      vitrine: { ouverte: s.marketEnabled, suspendue: s.marketSuspended, enPause: s.marketEnabled && !accesMarket(s), delaiJusquau: abonne(s) ? null : s.marketGraceUntil },
      commission,
      commissions: commissions.map((c) => ({ id: c.id, numero: c.number, vente: c.base, taux: c.rate, montant: c.amount, promo: c.credit, statut: c.status, motif: c.reason, date: c.createdAt })),
      paiements: paiements.map((p) => this.paiement(p)),
      moyens,
    };
  }

  paiement(p: Payment) {
    return { id: p.id, type: p.kind, pack: p.kind === 'abonnement' ? p.plan || 1 : null, mois: p.months, jours: p.days, publication: p.postId, montant: p.amount, moyen: p.method, reference: p.reference, statut: p.status, motif: p.reason, date: p.createdAt, decision: p.decidedAt };
  }

  // ───────────── Paiements
  /** Une référence de transaction ne sert qu'une fois, toutes boutiques confondues. */
  private async referenceLibre(method: string, reference?: string) {
    if (!reference) return;
    if (await this.db.payment.findFirst({ where: { method, reference, status: { not: 'refuse' } }, select: { id: true } })) {
      throw new ConflictException('Cette référence de paiement a déjà été déclarée');
    }
  }

  private async montant(shopId: string, b: Demande) {
    if (b.type === 'abonnement') {
      const mois = b.mois ?? 1;
      const s = await this.db.shop.findUniqueOrThrow({ where: { id: shopId }, select: { monthlyPrice: true, subscriptionUntil: true, plan: true } });
      // Sans pack précisé (anciennes versions de l'appli) : le pack en cours, sinon le Pack 1.
      const k = b.pack ?? (pack(s) || 1);
      const { prix } = await this.prixPack(k, s.monthlyPrice);
      return { mois, pack: k, montant: mois * prix };
    }
    if (b.type === 'sponsor') {
      const jours = b.jours ?? 0;
      if (!DUREES_SPONSOR.includes(jours)) throw new BadRequestException('Choisissez une durée');
      const p = await this.db.post.findFirst({ where: { id: b.publication ?? '', shopId, hidden: false, moderated: false } });
      if (!p) throw new BadRequestException('Publication introuvable ou retirée');
      if (await this.db.payment.count({ where: { shopId, kind: 'sponsor', postId: p.id, status: 'attente' } })) throw new BadRequestException('Cette publication a déjà un paiement en cours de vérification');
      return { mois: 0, jours, montant: jours * (await this.tarifs()).sponsorJour };
    }
    const s = await this.solde(shopId);
    const reste = s.solde - s.enVerification;
    if (reste <= 0) throw new BadRequestException(s.enVerification > 0 ? 'Le paiement est déjà en cours de vérification' : 'Aucune commission à régler');
    const montant = b.montant ?? reste;
    if (montant > reste) throw new BadRequestException(`Le montant dépasse ce qui reste dû (${reste} F)`);
    return { mois: 0, montant };
  }

  /** La boutique déclare un paiement qu'elle vient de faire ; rien n'est activé avant validation. */
  async declarer(shopId: string, employeeId: string, b: Demande) {
    const reference = b.reference?.trim().toUpperCase() || undefined;
    if (b.moyen !== 'especes' && !reference) throw new BadRequestException('Indiquez la référence de la transaction (elle figure sur le reçu)');
    if ((await this.db.payment.count({ where: { shopId, status: 'attente' } })) >= 3) throw new BadRequestException('Vos paiements précédents sont encore en cours de vérification');
    await this.referenceLibre(b.moyen, reference);
    const m = await this.montant(shopId, b);
    const p = await this.db.payment.create({ data: { shopId, employeeId, kind: b.type, months: m.mois, plan: m.pack ?? 0, days: m.jours ?? 0, postId: b.type === 'sponsor' ? b.publication : null, amount: m.montant, method: b.moyen, reference } });
    await this.journal.ecrire({ shopId, employeeId, action: 'facturation.declaree', entity: 'payment', entityId: p.id, summary: `${libelle(p)} déclaré` });
    return this.paiement(p);
  }

  /** Paiement reçu en main propre, ou mois offerts : enregistré et validé d'un coup par l'administration. */
  async enregistrer(shopId: string, adminId: string, b: Demande) {
    if (!(await this.db.shop.findUnique({ where: { id: shopId }, select: { id: true } }))) throw new NotFoundException('Boutique introuvable');
    if (b.moyen === 'offert' && b.type !== 'abonnement') throw new BadRequestException('Seul l’abonnement peut être offert. Pour une commission, annulez-la.');
    const reference = b.reference?.trim().toUpperCase() || undefined;
    await this.referenceLibre(b.moyen, reference);
    const m = await this.montant(shopId, b);
    const p = await this.db.payment.create({ data: { shopId, kind: b.type, months: m.mois, plan: m.pack ?? 0, amount: b.moyen === 'offert' ? 0 : m.montant, method: b.moyen, reference } });
    return this.decider(p.id, adminId, true);
  }

  async decider(id: string, adminId: string, valider: boolean, motif?: string) {
    const p = await this.db.payment.findUnique({ where: { id } });
    if (!p) throw new NotFoundException('Paiement introuvable');
    await this.db.$transaction(async (tx) => {
      // Deux validations simultanées ne doivent jamais ajouter deux fois les mois.
      const { count } = await tx.payment.updateMany({
        where: { id, status: 'attente' },
        data: { status: valider ? 'valide' : 'refuse', reason: motif?.trim() || null, decidedBy: adminId, decidedAt: new Date() },
      });
      if (!count) throw new ConflictException('Ce paiement a déjà été traité');
      if (valider && p.kind === 'sponsor') {
        if (!p.postId || !(await tx.post.count({ where: { id: p.postId } }))) throw new ConflictException('La publication n’existe plus : refusez ce paiement et remboursez la boutique');
        // Les jours commencent à la validation, ou à la suite de ceux déjà achetés.
        const encours = await tx.sponsorship.findFirst({ where: { postId: p.postId, endsAt: { gt: new Date() } }, orderBy: { endsAt: 'desc' } });
        const debut = encours?.endsAt ?? new Date();
        await tx.sponsorship.create({ data: { id, shopId: p.shopId, postId: p.postId, startsAt: debut, endsAt: new Date(debut.getTime() + p.days * 864e5) } });
      }
      if (!valider || p.kind !== 'abonnement') return;
      const s = await tx.shop.findUniqueOrThrow({ where: { id: p.shopId }, select: { subscriptionUntil: true, trialUntil: true, plan: true, monthlyPrice: true } });
      const maintenant = new Date();
      const nouveau = p.plan || 1;
      let depart = maintenant;
      if (s.subscriptionUntil && s.subscriptionUntil > maintenant) {
        // Changer de pack : les jours qui restent sont convertis à la valeur du nouveau pack (rien n'est perdu, rien n'est gagné).
        // Les jours offerts par l'essai ne valent rien : ils ne sont pas reportés sur un autre pack.
        const ancien = pack(s);
        const reste = s.subscriptionUntil.getTime() - maintenant.getTime();
        const essai = enEssai(s);
        if (ancien === nouveau) depart = s.subscriptionUntil;
        else if (!essai) {
          const [a, n] = await Promise.all([this.prixPack(ancien, s.monthlyPrice), this.prixPack(nouveau, s.monthlyPrice)]);
          depart = new Date(maintenant.getTime() + (n.prix > 0 ? Math.round((reste * a.prix) / n.prix) : reste));
        }
      }
      await tx.shop.update({ where: { id: p.shopId }, data: { subscriptionUntil: ajouterMois(depart, p.months), plan: nouveau, marketPaused: false } });
    });
    await this.journal.ecrire({
      shopId: p.shopId, action: valider ? 'facturation.validee' : 'facturation.refusee', entity: 'payment', entityId: id,
      summary: `${libelle(p)} ${valider ? 'validé' : 'refusé'} par GalsenEAT${motif ? ` : ${motif}` : ''}`,
    });
    return this.paiement(await this.db.payment.findUniqueOrThrow({ where: { id } }));
  }
}
