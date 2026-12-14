import { Controller, Get, Query } from '@nestjs/common';
import { PourAdmin } from '../core/auth.guard';
import { json } from '../core/outils';
import { PrismaService } from '../core/prisma.service';
import { FacturationService, enEssai, limiteRetard, pack, prixDeBase } from '../facturation/facturation.service';
import { RELANCE_H, sansReponseDepuis } from '../alertes/veille.service';

type Pas = 'jour' | 'semaine' | 'mois';
const JOUR = 86_400_000;
const PERIODES = [7, 30, 90, 365];
const ENCOURS = ['recue', 'preparation', 'prete'];

/** Début du jour en UTC, l'heure de Dakar. */
const minuit = (d: Date) => new Date(d.toISOString().slice(0, 10));
/** Lundi de la semaine. */
const lundi = (d: Date) => { const m = minuit(d); m.setUTCDate(m.getUTCDate() - ((m.getUTCDay() + 6) % 7)); return m; };
const premierDuMois = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));

function compter<T>(l: T[], cle: (x: T) => string | null | undefined) {
  const m = new Map<string, number>();
  for (const x of l) { const k = cle(x) || '—'; m.set(k, (m.get(k) ?? 0) + 1); }
  return [...m.entries()].map(([nom, n]) => ({ nom, n })).sort((a, b) => b.n - a.n);
}
const part = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);

interface Case {
  cle: string; debut: Date; abonnements: number; commissions: number; sponsors: number; ventes: number;
  commandes: number; remises: number; annulees: number; boutiques: number; clients: number; livreurs: number;
}

/**
 * Statistiques complètes de la plateforme, pour le tableau de bord de l'administration.
 * Les volumes restent modestes : on lit les lignes de la période et on regroupe ici, ce qui marche pareil sur SQLite et PostgreSQL.
 */
@PourAdmin()
@Controller('admin')
export class StatistiquesController {
  constructor(private readonly db: PrismaService, private readonly facturation: FacturationService) {}

  @Get('statistiques')
  async statistiques(@Query('jours') j?: string) {
    const jours = PERIODES.includes(Number(j)) ? Number(j) : 30;
    const pas: Pas = jours <= 31 ? 'jour' : jours <= 90 ? 'semaine' : 'mois';
    const maintenant = new Date();
    const fin = new Date(minuit(maintenant).getTime() + JOUR);
    const debut = new Date(fin.getTime() - jours * JOUR);
    const avant = new Date(debut.getTime() - jours * JOUR);
    const dans7 = new Date(maintenant.getTime() + 7 * JOUR);
    const il7 = new Date(maintenant.getTime() - 7 * JOUR);
    const il30 = new Date(maintenant.getTime() - 30 * JOUR);
    const t = await this.facturation.tarifs();

    const [
      paiements, commissionsP, commandes, boutiquesN, clientsN, livreursN,
      boutiques, abonnes, attente, dues, payees, anciennes, livraisons, livreurs,
      publications, likes, commentaires, suivis, sponsors, avis, litiges, signalements, acces, sansReponse,
      articles, appareils, clientsVilles,
    ] = await Promise.all([
      this.db.payment.findMany({ where: { status: 'valide', decidedAt: { gte: avant } }, select: { kind: true, amount: true, method: true, months: true, decidedAt: true, shopId: true } }),
      this.db.commission.findMany({ where: { status: 'due', createdAt: { gte: avant } }, select: { base: true, amount: true, createdAt: true } }),
      this.db.marketOrder.findMany({
        where: { createdAt: { gte: avant } },
        select: { id: true, shopId: true, customerId: true, status: true, delivery: true, kind: true, total: true, discount: true, platformShare: true, items: true, receivedAt: true, createdAt: true, statusAt: true, cancelledBy: true, shop: { select: { name: true } } },
      }),
      this.db.shop.findMany({ where: { createdAt: { gte: avant } }, select: { createdAt: true } }),
      this.db.customer.findMany({ where: { createdAt: { gte: avant } }, select: { createdAt: true } }),
      this.db.courier.findMany({ where: { createdAt: { gte: avant } }, select: { createdAt: true } }),
      this.db.shop.findMany({
        where: { deletedAt: null },
        select: {
          id: true, name: true, phone: true, city: true, profile: true, active: true, marketEnabled: true, marketSuspended: true, verifiedAt: true,
          verificationAskedAt: true, subscriptionUntil: true, trialUntil: true, plan: true, monthlyPrice: true, featured: true, createdAt: true,
        },
      }),
      this.db.payment.groupBy({ by: ['shopId'], where: { kind: 'abonnement', status: 'valide' }, _count: true }),
      this.db.payment.count({ where: { status: 'attente' } }),
      this.db.commission.groupBy({ by: ['shopId'], where: { status: 'due' }, _sum: { amount: true } }),
      this.db.payment.groupBy({ by: ['shopId'], where: { kind: 'commission', status: 'valide' }, _sum: { amount: true } }),
      this.db.commission.groupBy({ by: ['shopId'], where: { status: 'due', createdAt: { lt: limiteRetard() } }, _sum: { amount: true } }),
      this.db.delivery.findMany({ where: { createdAt: { gte: debut } }, select: { status: true, createdAt: true, startedAt: true, endedAt: true, fee: true, courierId: true } }),
      this.db.courier.findMany({ where: { active: true }, select: { available: true, appSeenAt: true, positionAt: true } }),
      this.db.post.count({ where: { createdAt: { gte: debut } } }),
      this.db.postLike.count({ where: { createdAt: { gte: debut } } }),
      this.db.postComment.count({ where: { createdAt: { gte: debut } } }),
      this.db.follow.count({ where: { createdAt: { gte: debut } } }),
      this.db.sponsorship.findMany({ where: { endsAt: { gte: debut } }, select: { startsAt: true, endsAt: true, views: true, clicks: true } }),
      this.db.review.findMany({ where: { createdAt: { gte: debut } }, select: { stars: true } }),
      this.db.dispute.findMany({ where: { createdAt: { gte: debut } }, select: { reason: true, status: true } }),
      this.db.report.count({ where: { handledAt: null } }),
      this.db.accessRequest.count({ where: { status: 'attente' } }),
      this.db.marketOrder.count({ where: sansReponseDepuis(RELANCE_H) }),
      this.db.marketProduct.findMany({ select: { kind: true, categoryKind: true, published: true, hidden: true, stock: true, adminPrice: true, featured: true, shop: { select: { marketEnabled: true, active: true, marketSuspended: true } } } }),
      this.db.device.findMany({ where: { revoked: false, OR: [{ lastSyncAt: { gte: il30 } }, { appSeenAt: { gte: il30 } }] }, select: { shopId: true, platform: true, lastSyncAt: true, appSeenAt: true } }),
      this.db.customer.findMany({ where: { deletedAt: null }, select: { city: true, active: true, createdAt: true } }),
    ]);

    // ───────────── Cases du graphique
    const ouvrir = pas === 'jour' ? minuit : pas === 'semaine' ? lundi : premierDuMois;
    const cases: Case[] = [];
    for (let d = ouvrir(debut); d < fin;) {
      cases.push({ cle: d.toISOString().slice(0, 10), debut: new Date(d), abonnements: 0, commissions: 0, sponsors: 0, ventes: 0, commandes: 0, remises: 0, annulees: 0, boutiques: 0, clients: 0, livreurs: 0 });
      d = pas === 'jour' ? new Date(d.getTime() + JOUR) : pas === 'semaine' ? new Date(d.getTime() + 7 * JOUR) : new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
    }
    const caseDe = (d: Date | null) => {
      if (!d || d < debut) return null;
      const k = ouvrir(d).toISOString().slice(0, 10);
      return cases.find((c) => c.cle === k) ?? null;
    };
    const dans = (d: Date | null | undefined, a: Date, b: Date) => !!d && d >= a && d < b;

    // ───────────── Totaux de la période et de la précédente
    const totaux = (a: Date, b: Date) => {
      const p = paiements.filter((x) => dans(x.decidedAt, a, b));
      const c = commissionsP.filter((x) => dans(x.createdAt, a, b));
      const o = commandes.filter((x) => dans(x.createdAt, a, b));
      const remises = o.filter((x) => x.status === 'livree' || x.receivedAt);
      const annulees = o.filter((x) => x.status === 'annulee');
      const somme = (k: string) => p.filter((x) => x.kind === k).reduce((s, x) => s + x.amount, 0);
      const ventes = c.reduce((s, x) => s + x.base, 0);
      return {
        encaisse: p.reduce((s, x) => s + x.amount, 0), abonnements: somme('abonnement'), commissions: somme('commission'), sponsors: somme('sponsor'),
        commissionsGagnees: c.reduce((s, x) => s + x.amount, 0), ventes, ventesRemises: c.length,
        commandes: o.length, montantCommandes: o.filter((x) => x.status !== 'annulee').reduce((s, x) => s + x.total, 0), remises: remises.length, annulees: annulees.length,
        panierMoyen: c.length ? Math.round(ventes / c.length) : 0, tauxAnnulation: part(annulees.length, o.length), tauxRemise: part(remises.length, o.length),
        reductions: o.reduce((s, x) => s + x.discount, 0), partGalsenEAT: o.reduce((s, x) => s + x.platformShare, 0),
        acheteurs: new Set(o.map((x) => x.customerId)).size,
        boutiques: boutiquesN.filter((x) => dans(x.createdAt, a, b)).length, clients: clientsN.filter((x) => dans(x.createdAt, a, b)).length, livreurs: livreursN.filter((x) => dans(x.createdAt, a, b)).length,
      };
    };

    for (const x of paiements) { const c = caseDe(x.decidedAt); if (c) c[x.kind === 'abonnement' ? 'abonnements' : x.kind === 'sponsor' ? 'sponsors' : 'commissions'] += x.amount; }
    for (const x of commissionsP) { const c = caseDe(x.createdAt); if (c) c.ventes += x.base; }
    for (const x of commandes) {
      const c = caseDe(x.createdAt);
      if (!c) continue;
      c.commandes++;
      if (x.status === 'annulee') c.annulees++;
      else if (x.status === 'livree' || x.receivedAt) c.remises++;
    }
    for (const [l, k] of [[boutiquesN, 'boutiques'], [clientsN, 'clients'], [livreursN, 'livreurs']] as const) for (const x of l) { const c = caseDe(x.createdAt); if (c) c[k]++; }

    // ───────────── Market de la période
    const periode = commandes.filter((x) => x.createdAt >= debut);
    const remisesP = periode.filter((x) => x.status === 'livree' || x.receivedAt);
    const parBoutique = new Map<string, { id: string; nom: string; total: number; commandes: number; annulees: number }>();
    for (const o of periode) {
      const b = parBoutique.get(o.shopId) ?? { id: o.shopId, nom: o.shop.name, total: 0, commandes: 0, annulees: 0 };
      parBoutique.set(o.shopId, b);
      b.commandes++;
      if (o.status === 'annulee') b.annulees++;
      else b.total += o.total;
    }
    const parArticle = new Map<string, { nom: string; boutique: string; photo: string | null; qte: number; total: number }>();
    for (const o of remisesP) {
      for (const i of json<{ produit?: string; label: string; qty: number; price: number; photo?: string | null }[]>(o.items, [])) {
        if (!i.produit) continue;
        const a = parArticle.get(i.produit) ?? { nom: i.label, boutique: o.shop.name, photo: i.photo ?? null, qte: 0, total: 0 };
        parArticle.set(i.produit, a);
        a.qte += i.qty;
        a.total += i.qty * i.price;
      }
    }
    const acheteurs = new Map<string, number>();
    for (const o of periode) acheteurs.set(o.customerId, (acheteurs.get(o.customerId) ?? 0) + 1);
    const delais = periode.filter((x) => x.statusAt && x.status !== 'recue').map((x) => (x.statusAt!.getTime() - x.createdAt.getTime()) / 60_000).filter((m) => m >= 0 && m < 7 * 24 * 60).sort((a, b) => a - b);
    const enVente = articles.filter((a) => a.published && !a.hidden && a.shop.marketEnabled && a.shop.active && !a.shop.marketSuspended);

    // ───────────── Abonnements
    const actives = boutiques.filter((s) => s.subscriptionUntil && s.subscriptionUntil > maintenant);
    const essais = actives.filter((s) => enEssai(s));
    const payantes = actives.filter((s) => !enEssai(s));
    const essaisCommences = boutiques.filter((s) => s.trialUntil);
    const convertis = essaisCommences.filter((s) => s.subscriptionUntil && s.subscriptionUntil > s.trialUntil!);
    const fiche = (s: (typeof boutiques)[number]) => ({ id: s.id, nom: s.name, telephone: s.phone, ville: s.city, fin: s.subscriptionUntil, essai: enEssai(s) });
    const aboP = paiements.filter((x) => x.kind === 'abonnement' && x.decidedAt! >= debut);
    const payeurs = new Set(abonnes.map((x) => x.shopId));

    // ───────────── Commissions dues
    const de = (l: { shopId: string; _sum: { amount: number | null } }[], id: string) => l.find((x) => x.shopId === id)?._sum.amount ?? 0;
    const nomDe = new Map(boutiques.map((s) => [s.id, s]));
    const soldes = dues.map((d) => ({ id: d.shopId, nom: nomDe.get(d.shopId)?.name ?? '—', solde: (d._sum.amount ?? 0) - de(payees, d.shopId), enRetard: Math.max(0, de(anciennes, d.shopId) - de(payees, d.shopId)) }));

    // ───────────── Boutiques actives (un appareil a synchronisé)
    const vues7 = new Set(appareils.filter((a) => (a.lastSyncAt && a.lastSyncAt >= il7) || (a.appSeenAt && a.appSeenAt >= il7)).map((a) => a.shopId));
    const vues30 = new Set(appareils.map((a) => a.shopId));

    // ───────────── Livraisons
    const finies = livraisons.filter((x) => ['livree', 'echouee'].includes(x.status));
    const durees = livraisons.filter((x) => x.status === 'livree' && x.startedAt && x.endedAt).map((x) => (x.endedAt!.getTime() - x.startedAt!.getTime()) / 60_000);

    return {
      periode: { jours, pas, debut, fin },
      tarifs: { mensuel: t.mensuel, pack2: t.pack2, pack3: t.pack3, commission: t.commission },
      series: cases.map(({ debut: d, ...c }) => ({ ...c, debut: d })),
      totaux: { actuel: totaux(debut, fin), precedent: totaux(avant, debut) },
      abonnements: {
        payantes: payantes.length, essais: essais.length,
        revenuMensuel: payantes.reduce((s, x) => s + (pack(x) === 1 && x.monthlyPrice != null ? x.monthlyPrice : prixDeBase(t, pack(x))), 0),
        parPack: [1, 2, 3].map((k) => ({ pack: k, boutiques: payantes.filter((x) => pack(x) === k).length })),
        essaisCommences: essaisCommences.length, convertis: convertis.length, tauxConversion: part(convertis.length, essaisCommences.filter((s) => s.trialUntil! < maintenant || convertis.includes(s)).length),
        jamaisPaye: boutiques.filter((s) => !payeurs.has(s.id) && !enEssai(s)).length,
        expirentBientot: actives.filter((s) => s.subscriptionUntil! <= dans7).sort((a, b) => +a.subscriptionUntil! - +b.subscriptionUntil!).map(fiche),
        expireesRecemment: boutiques.filter((s) => s.subscriptionUntil && s.subscriptionUntil <= maintenant && s.subscriptionUntil >= il30).sort((a, b) => +b.subscriptionUntil! - +a.subscriptionUntil!).map(fiche),
        moyens: compter(aboP, (x) => x.method).map((m) => ({ ...m, montant: aboP.filter((x) => (x.method || '—') === m.nom).reduce((s, x) => s + x.amount, 0) })),
        moisVendus: aboP.reduce((s, x) => s + x.months, 0), moisOfferts: aboP.filter((x) => x.method === 'offert').reduce((s, x) => s + x.months, 0),
      },
      commissions: {
        aEncaisser: soldes.reduce((s, x) => s + Math.max(0, x.solde), 0), enRetard: soldes.reduce((s, x) => s + x.enRetard, 0),
        debiteurs: soldes.filter((x) => x.solde > 0).sort((a, b) => b.solde - a.solde).slice(0, 8), nbDebiteurs: soldes.filter((x) => x.solde > 0).length,
      },
      market: {
        parStatut: compter(periode, (x) => (x.status === 'annulee' ? (x.cancelledBy === 'delai' ? 'sansreponse' : 'annulee') : x.receivedAt ? 'livree' : x.status)),
        parGenre: compter(periode, (x) => x.kind), parRemise: compter(periode, (x) => x.delivery),
        topBoutiques: [...parBoutique.values()].sort((a, b) => b.total - a.total).slice(0, 8),
        topArticles: [...parArticle.values()].sort((a, b) => b.total - a.total).slice(0, 8),
        clientsFideles: [...acheteurs.values()].filter((n) => n > 1).length, acheteurs: acheteurs.size,
        delaiReponseMin: delais.length ? Math.round(delais[Math.floor(delais.length / 2)]) : null,
        enCours: commandes.filter((x) => ENCOURS.includes(x.status) && !x.receivedAt).length,
        articles: {
          enVente: enVente.length, ruptures: enVente.filter((a) => a.kind === 'article' && a.stock <= 0).length, masques: articles.filter((a) => a.hidden).length,
          prixFixes: articles.filter((a) => a.adminPrice !== null).length, vedettes: articles.filter((a) => a.featured).length, total: articles.length,
          parCategorie: compter(enVente, (a) => a.categoryKind ?? 'autre'), parGenre: compter(enVente, (a) => a.kind),
        },
        avis: { nombre: avis.length, moyenne: avis.length ? Math.round((avis.reduce((s, x) => s + x.stars, 0) / avis.length) * 10) / 10 : null },
        litiges: { nombre: litiges.length, ouverts: litiges.filter((x) => x.status !== 'clos').length, motifs: compter(litiges, (x) => x.reason) },
      },
      boutiques: {
        total: boutiques.length, actives7: vues7.size, actives30: vues30.size,
        vitrines: boutiques.filter((s) => s.marketEnabled && s.active && !s.marketSuspended).length, verifiees: boutiques.filter((s) => s.verifiedAt).length,
        aVerifier: boutiques.filter((s) => s.verificationAskedAt && !s.verifiedAt).length, suspendues: boutiques.filter((s) => s.marketSuspended).length,
        bloquees: boutiques.filter((s) => !s.active).length, vedettes: boutiques.filter((s) => s.featured).length,
        parProfil: compter(boutiques, (s) => s.profile), parVille: compter(boutiques, (s) => s.city?.trim()).slice(0, 8),
        plateformes: compter(appareils, (a) => a.platform ?? 'android'),
      },
      clients: { total: clientsVilles.length, suspendus: clientsVilles.filter((c) => !c.active).length, parVille: compter(clientsVilles, (c) => c.city?.trim()).slice(0, 8) },
      livraisons: {
        total: livraisons.length, parStatut: compter(livraisons, (x) => x.status), tauxReussite: part(finies.filter((x) => x.status === 'livree').length, finies.length),
        dureeMin: durees.length ? Math.round(durees.reduce((s, x) => s + x, 0) / durees.length) : null, frais: livraisons.filter((x) => x.status === 'livree').reduce((s, x) => s + x.fee, 0),
        livreursActifs: livreurs.length, enService: livreurs.filter((l) => l.available && l.positionAt && l.positionAt >= new Date(maintenant.getTime() - 15 * 60_000)).length,
        livreursOccupes: new Set(livraisons.filter((x) => x.courierId).map((x) => x.courierId)).size,
      },
      social: {
        publications, likes, commentaires, suivis,
        sponsors: { actifs: sponsors.filter((s) => s.startsAt <= maintenant && s.endsAt > maintenant).length, vues: sponsors.reduce((s, x) => s + x.views, 0), clics: sponsors.reduce((s, x) => s + x.clicks, 0) },
      },
      aFaire: {
        paiements: attente, acces, signalements, sansReponse, litiges: await this.db.dispute.count({ where: { status: { not: 'clos' } } }),
        verifications: boutiques.filter((s) => s.verificationAskedAt && !s.verifiedAt).length, expirent: actives.filter((s) => s.subscriptionUntil! <= dans7).length,
      },
    };
  }
}
