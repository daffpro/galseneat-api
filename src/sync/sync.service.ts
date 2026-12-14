import { BadRequestException, ForbiddenException, HttpException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Acteur } from '../core/auth.guard';
import { EntreeJournal, JournalService } from '../core/journal.service';
import { dakar, json, photoHebergee, sansAccents } from '../core/outils';
import { PrismaService } from '../core/prisma.service';
import { FacturationService, abonne } from '../facturation/facturation.service';
import { ReservationService, lireDate } from '../reservation/reservation.service';
import {
  AJOUT_SEUL, ECRITURE_STOCK, ECRITURE_VENDEUR, LECTURE_INTERDITE_VENDEUR, MOUVEMENTS_VENDEUR, TABLES, Table, actionJournal, peut, sansAbonnement,
} from '../core/regles';

export interface Changement {
  table: string;
  id: string;
  donnees: Record<string, unknown>;
  modifieLe: string; // ISO
  supprime?: boolean;
}

type Tx = Prisma.TransactionClient;
const MAX_CHANGEMENTS = 500;
const MAX_OCTETS_LIGNE = 64 * 1024;
/** Ce qu'une boutique peut envoyer en un jour : bien plus que l'usage, assez peu pour ne pas remplir la base. */
const MAX_OCTETS_JOUR = 200 * 1024 * 1024;
const PRIX_MAX = 100_000_000;
const QUANTITE_MAX = 1_000_000;
const DECLINAISONS_MAX = 300;
const ETATS_COMMANDE = new Set(['recue', 'preparation', 'prete', 'livree', 'annulee']);
const ID_VALIDE = /^[A-Za-z0-9_-]{6,64}$/;

/** Les téléphones envoient ce qu'ils veulent : ce qui devient public est remis en forme ici. */
const montant = (x: unknown) => Math.min(PRIX_MAX, Math.max(0, Math.round(Number(x) || 0)));
const texte = (x: unknown, max: number) => (typeof x === 'string' || typeof x === 'number' ? String(x).slice(0, max) : '');

/** Montant lisible pour le journal. */
const fcfa = (n: unknown) => `${Math.round(Number(n) || 0).toLocaleString('fr-FR').replace(/ | /g, ' ')} F`;

@Injectable()
export class SyncService {
  private readonly volumes = new Map<string, number>();
  private jourVolumes = '';

  constructor(private readonly db: PrismaService, private readonly journal: JournalService, private readonly facturation: FacturationService, private readonly agenda: ReservationService) {}

  /** Réserve `n` révisions consécutives pour la boutique et renvoie la première. */
  private async reserver(tx: Tx, shopId: string, n: number): Promise<number> {
    const s = await tx.shop.update({ where: { id: shopId }, data: { rev: { increment: n } }, select: { rev: true } });
    return s.rev - n + 1;
  }

  private compterVolume(shopId: string, octets: number) {
    const jour = new Date().toISOString().slice(0, 10);
    if (jour !== this.jourVolumes) this.volumes.clear();
    this.jourVolumes = jour;
    const total = (this.volumes.get(shopId) ?? 0) + octets;
    if (total > MAX_OCTETS_JOUR) throw new HttpException('Trop de données envoyées aujourd’hui. Réessayez demain ou contactez GalsenEAT.', 429);
    this.volumes.set(shopId, total);
  }

  /** Abonnement et vitrine : ce que l'appli doit savoir pour n'envoyer que ce qui sera accepté. */
  private async abonnement(shopId: string) {
    const s = await this.db.shop.findUniqueOrThrow({ where: { id: shopId }, select: { rev: true, subscriptionUntil: true, marketEnabled: true } });
    return { rev: s.rev, abonnement: { actif: abonne(s), jusquau: s.subscriptionUntil, vitrine: s.marketEnabled } };
  }

  /**
   * `garde` : l'appli sait garder chez elle les lignes suspendues (sans abonnement). Une version plus ancienne viderait
   * sa file d'envoi ; on lui répond donc 402 avant toute écriture, et rien n'est perdu.
   */
  async pousser(a: Acteur, appareil: string | undefined, changements: Changement[], ip?: string, garde = false) {
    if (!Array.isArray(changements)) throw new BadRequestException('changements attendus');
    if (changements.length > MAX_CHANGEMENTS) throw new BadRequestException(`${MAX_CHANGEMENTS} changements maximum par envoi`);
    this.compterVolume(a.shop, JSON.stringify(changements).length);
    const vendeur = a.role === 'VENDEUR';
    const { abonnement } = await this.abonnement(a.shop);
    const suspendus: { table: string; id: string }[] = [];

    // 1. Contrôles avant toute écriture (une ligne refusée ne bloque pas les autres)
    const refuses: { table: string; id: string; raison: string }[] = [];
    const valides: (Changement & { t: Table; quand: Date })[] = [];
    for (const c of changements) {
      const raison = this.controler(c, vendeur, peut(a, 'stock'));
      if (raison) refuses.push({ table: String(c?.table), id: String(c?.id), raison });
      else if (!abonnement.actif && !sansAbonnement(c.table, abonnement.vitrine)) suspendus.push({ table: c.table, id: c.id });
      else valides.push({ ...c, t: c.table as Table, quand: new Date(c.modifieLe) });
    }

    if (suspendus.length && !garde) throw new HttpException('Abonnement requis pour la sauvegarde en ligne. Vos données restent sur ce téléphone.', 402);

    // 2. Écriture : on ne garde que ce qui est nouveau ou plus récent
    const journal: EntreeJournal[] = [];
    const mouvements: { variantId: string; qty: number }[] = [];
    const produitsTouches = new Set<string>();
    const commandesTouchees = new Set<string>();
    let acceptes = 0;
    let ignores = 0;

    await this.db.$transaction(async (tx) => {
      const existants = new Map<string, { updatedAt: Date; data: string }>();
      for (const t of new Set(valides.map((v) => v.t))) {
        const ids = valides.filter((v) => v.t === t).map((v) => v.id);
        const rows = await tx.syncRecord.findMany({ where: { shopId: a.shop, table: t, id: { in: ids } }, select: { id: true, updatedAt: true, data: true } });
        rows.forEach((r) => existants.set(`${t}:${r.id}`, r));
      }
      const vus = new Set<string>();
      const aEcrire = valides.filter((c) => {
        const ex = existants.get(`${c.t}:${c.id}`);
        // La même ligne deux fois dans un envoi ne compte pas deux fois dans le stock.
        if (AJOUT_SEUL.has(c.t) && vus.size === vus.add(`${c.t}:${c.id}`).size) return false;
        if (!ex) return true;
        if (AJOUT_SEUL.has(c.t)) return false; // déjà reçu : renvoi sans effet
        return c.quand.getTime() > ex.updatedAt.getTime(); // dernier écrit gagne
      });
      ignores = valides.length - aEcrire.length;
      if (!aEcrire.length) return;

      let rev = await this.reserver(tx, a.shop, aEcrire.length);
      for (const c of aEcrire) {
        const nouveau = !existants.has(`${c.t}:${c.id}`);
        // Une appli plus ancienne ne connaît pas tous les champs : ceux qu'elle n'envoie pas sont gardés.
        const avant = c.supprime ? {} : json<Record<string, unknown>>(existants.get(`${c.t}:${c.id}`)?.data, {});
        const data = JSON.stringify({ ...avant, ...c.donnees, id: c.id });
        await tx.syncRecord.upsert({
          where: { shopId_table_id: { shopId: a.shop, table: c.t, id: c.id } },
          create: { shopId: a.shop, table: c.t, id: c.id, data, updatedAt: c.quand, deleted: !!c.supprime, rev, deviceId: appareil, employeeId: a.sub },
          update: { data, updatedAt: c.quand, deleted: !!c.supprime, rev, deviceId: appareil, employeeId: a.sub },
        });
        rev++;
        acceptes++;
        this.consequences(c, nouveau, a, appareil, ip, journal, mouvements, produitsTouches, commandesTouchees);
      }
      for (const m of mouvements) {
        await tx.variantStock.upsert({
          where: { shopId_variantId: { shopId: a.shop, variantId: m.variantId } },
          create: { shopId: a.shop, variantId: m.variantId, qty: m.qty },
          update: { qty: { increment: m.qty } },
        });
      }
    });

    if (appareil) await this.db.device.updateMany({ where: { id: appareil, shopId: a.shop }, data: { lastSyncAt: new Date() } });
    await this.db.employee.update({ where: { id: a.sub }, data: { lastSeenAt: new Date() } });
    await this.journal.ecrire(journal);
    // 3. Projections publiques (place de marché)
    if (mouvements.length) {
      const variantes = await this.db.syncRecord.findMany({ where: { shopId: a.shop, table: 'variants', id: { in: mouvements.map((m) => m.variantId) } } });
      variantes.forEach((v) => produitsTouches.add(String(json<Record<string, unknown>>(v.data, {}).product_id ?? '')));
    }
    await this.projeterProduits(a.shop, [...produitsTouches].filter(Boolean));
    await this.projeterCommandes(a.shop, [...commandesTouchees]);
    return { acceptes, ignores, refuses, suspendus, ...(await this.abonnement(a.shop)) };
  }

  private controler(c: Changement, vendeur: boolean, stock: boolean): string | null {
    if (!c || typeof c !== 'object') return 'format';
    if (!TABLES.includes(c.table as Table)) return 'table inconnue';
    if (typeof c.id !== 'string' || !ID_VALIDE.test(c.id)) return 'identifiant invalide';
    if (!c.donnees || typeof c.donnees !== 'object' || Array.isArray(c.donnees)) return 'données invalides';
    const quand = new Date(c.modifieLe);
    if (Number.isNaN(quand.getTime())) return 'date invalide';
    if (quand.getTime() > Date.now() + 10 * 60 * 1000) return 'date dans le futur (horloge de l’appareil)';
    if (JSON.stringify(c.donnees).length > MAX_OCTETS_LIGNE) return 'ligne trop lourde';
    const t = c.table as Table;
    if (vendeur && !(stock && ECRITURE_STOCK.has(t) && !c.supprime)) {
      if (!ECRITURE_VENDEUR.has(t)) return 'réservé au gérant';
      if (c.supprime) return 'suppression réservée au gérant';
      if (t === 'stock_moves' && !MOUVEMENTS_VENDEUR.has(String(c.donnees.kind))) return 'ajustement de stock réservé au gérant';
      if (t === 'tontine_payouts' && (c.donnees.method !== 'marchandise' || !c.donnees.sale_id)) return 'remise du pot en argent réservée au gérant';
    }
    if (t === 'stock_moves') {
      const q = Number(c.donnees.qty);
      if (!Number.isInteger(q) || Math.abs(q) > QUANTITE_MAX) return 'quantité invalide';
      if (typeof c.donnees.variant_id !== 'string' || !ID_VALIDE.test(c.donnees.variant_id)) return 'déclinaison invalide';
      // Un vendeur ne cache pas une sortie derrière une « vente » qui ajoute du stock, ni l'inverse.
      if (vendeur && !stock && (c.donnees.kind === 'vente' ? q > 0 : q < 0)) return 'mouvement de stock incohérent';
    }
    return null;
  }

  /** Journal, mouvements de stock et projections déclenchés par une écriture. */
  private consequences(
    c: Changement & { t: Table }, nouveau: boolean, a: Acteur, appareil: string | undefined, ip: string | undefined,
    journal: EntreeJournal[], mouvements: { variantId: string; qty: number }[], produits: Set<string>, commandes: Set<string>,
  ) {
    const d = c.donnees;
    const base = { shopId: a.shop, employeeId: a.sub, deviceId: appareil, entity: c.t, entityId: c.id, ip };
    if (c.t === 'stock_moves' && nouveau && !c.supprime) {
      mouvements.push({ variantId: String(d.variant_id), qty: Number(d.qty) || 0 });
      if (d.kind === 'ajustement' || d.kind === 'inventaire') journal.push({ ...base, action: 'stock.ajuste', summary: `${Number(d.qty) > 0 ? '+' : ''}${d.qty} · ${d.ref ?? ''}` });
    }
    if (c.t === 'products' || c.t === 'variants') produits.add(String(c.t === 'products' ? c.id : d.product_id ?? ''));
    if (c.t === 'orders' || c.t === 'order_events' || c.t === 'order_items') commandes.add(String(c.t === 'orders' ? c.id : d.order_id ?? ''));

    const importantes: Table[] = [
      'sales', 'returns', 'orders', 'purchases', 'expenses', 'payments', 'supplier_payments', 'products', 'customers', 'suppliers', 'categories', 'settings',
      'events', 'tontines', 'tontine_members', 'tontine_contributions', 'tontine_payouts',
    ];
    if (!importantes.includes(c.t)) return;
    let summary = '';
    if (c.t === 'sales') summary = d.status === 'annulee' ? `Vente ${d.number} annulée (${fcfa(d.total)})` : `Vente ${d.number ?? ''} · ${fcfa(d.total)} · ${d.method ?? ''}`;
    else if (c.t === 'returns') summary = `Retour ${d.number ?? ''} · ${fcfa(d.amount)} (${d.method ?? ''})`;
    else if (c.t === 'orders') summary = `Commande ${d.number ?? ''} · ${d.status ?? ''} · ${fcfa(d.total)}`;
    else if (c.t === 'purchases') summary = `Achat ${d.number ?? ''} · ${fcfa(d.total)}`;
    else if (c.t === 'expenses') summary = `${d.category ?? ''} — ${d.label ?? ''} · ${fcfa(d.amount)}`;
    else if (c.t === 'payments' || c.t === 'supplier_payments') summary = `${d.kind ?? 'règlement'} · ${fcfa(d.amount)} (${d.method ?? ''})`;
    else if (c.t === 'events') summary = `${d.name ?? 'Événement'} · ${d.place ?? ''} · ${d.start_date ?? ''} → ${d.end_date ?? ''} (${d.status ?? ''})`;
    else if (c.t === 'tontines') summary = `${d.name ?? 'Tontine'} · ${fcfa(d.amount)} / ${d.frequency ?? ''}`;
    else if (c.t === 'tontine_members') summary = `Membre n° ${d.position ?? '?'} (${d.shares ?? 1} part)`;
    else if (c.t === 'tontine_contributions') summary = `Cotisation tour ${d.round ?? '?'} · ${fcfa(d.amount)} (${d.method ?? ''})`;
    else if (c.t === 'tontine_payouts') summary = `Pot du tour ${d.round ?? '?'} versé · ${fcfa(d.amount)} (${d.method ?? ''})`;
    else summary = String(d.name ?? d.label ?? d.key ?? c.id);
    const action = c.t === 'sales' && d.status === 'annulee' ? 'vente.annulee' : actionJournal(c.t, nouveau, !!c.supprime);
    journal.push({ ...base, action, summary });
  }

  /** Tient à jour la vitrine publique des produits touchés. */
  async projeterProduits(shopId: string, ids: string[]) {
    if (!ids.length) return;
    // L'identifiant d'un article est public : celui d'une autre boutique ne peut être ni repris ni modifié.
    const ailleurs = new Set((await this.db.marketProduct.findMany({ where: { id: { in: ids }, shopId: { not: shopId } }, select: { id: true } })).map((x) => x.id));
    const recs = (await this.db.syncRecord.findMany({ where: { shopId, table: 'products', id: { in: ids } } })).filter((r) => !ailleurs.has(r.id));
    const variantes = await this.db.syncRecord.findMany({ where: { shopId, table: 'variants', deleted: false } });
    const cats = await this.db.syncRecord.findMany({ where: { shopId, table: 'categories' } });
    const stocks = await this.db.variantStock.findMany({ where: { shopId } });
    const stockDe = new Map(stocks.map((s) => [s.variantId, s.qty]));
    const catDe = new Map(cats.map((c) => [c.id, json<Record<string, unknown>>(c.data, {})]));
    for (const r of recs) {
      const p = json<Record<string, unknown>>(r.data, {});
      const vs = variantes.map((v) => json<Record<string, unknown>>(v.data, {})).filter((v) => v.product_id === r.id).slice(0, DECLINAISONS_MAX);
      const kind = p.kind === 'service' || p.kind === 'location' ? p.kind : 'article';
      const entier = (x: unknown) => montant(x) || null;
      const pubVariants = vs.map((v) => ({
        id: v.id, size: texte(v.size, 60), color: texte(v.color, 60), price: montant(v.price) || montant(p.price),
        // Un service ne s'épuise pas : c'est l'agenda qui dit s'il reste de la place.
        stock: kind === 'service' ? 99 : Math.max(0, stockDe.get(String(v.id)) ?? 0),
        ...(kind === 'service' && entier(v.duration) ? { duree: entier(v.duration) } : {}),
      }));
      const stock = pubVariants.reduce((s, v) => s + v.stock, 0);
      const cat = p.category_id ? catDe.get(String(p.category_id)) : undefined;
      const visible = !r.deleted && p.active !== 0 && p.active !== false && (p.published === 1 || p.published === true);
      if (r.deleted) {
        await this.db.post.deleteMany({ where: { id: r.id, shopId, auto: true } });
        await this.db.marketProduct.deleteMany({ where: { id: r.id, shopId } });
        continue;
      }
      const ligne = {
        shopId, name: texte(p.name, 120) || 'Article', brand: texte(p.brand, 60) || null,
        category: texte(cat?.name, 60) || null, categoryKind: texte(cat?.kind, 30) || null,
        description: texte(p.description, 2000) || null, price: kind !== 'article' && pubVariants.length ? Math.min(...pubVariants.map((v) => v.price)) : montant(p.price),
        kind, duration: kind === 'service' ? (entier(p.duration) ?? 60) : null, place: kind === 'service' ? (['atelier', 'domicile', 'deux'].includes(String(p.place)) ? String(p.place) : 'atelier') : null,
        travelFee: kind === 'service' ? entier(p.travel_fee) : null, caution: kind === 'location' ? entier(p.caution) : null,
        photoUrl: photoHebergee(p.photo_url), variants: JSON.stringify(pubVariants), stock, published: visible,
        days: JSON.stringify((Array.isArray(p.days) ? p.days : json<unknown[]>(typeof p.days === 'string' ? p.days : '[]', [])).map(Number).filter((j) => Number.isInteger(j) && j >= 0 && j <= 6)),
        searchText: sansAccents([texte(p.name, 120), texte(p.brand, 60), texte(cat?.name, 60), texte(p.reference, 60), ...pubVariants.map((v) => `${v.size} ${v.color}`)].filter(Boolean).join(' ')),
      };
      await this.db.marketProduct.upsert({ where: { id: r.id }, create: { id: r.id, ...ligne }, update: ligne });
      // Un article mis en vitrine avec sa photo paraît tout seul dans le fil, une seule fois.
      if (visible && ligne.photoUrl) await this.db.post.upsert({ where: { id: r.id }, create: { id: r.id, shopId, productId: r.id, auto: true }, update: {} });
    }
  }

  /** Les étapes d'une commande passée sur la place de marché remontent au client. */
  async projeterCommandes(shopId: string, ids: string[]) {
    if (!ids.length) return;
    const recs = await this.db.syncRecord.findMany({ where: { shopId, table: 'orders', id: { in: ids } } });
    for (const r of recs) {
      const o = json<Record<string, unknown>>(r.data, {});
      const status = String(o.status ?? 'recue');
      // Annulée par le client, GalsenEAT ou faute de réponse : un téléphone resté hors ligne ne la relance pas.
      if (o.source === 'market' && status !== 'annulee' && status !== 'livree') {
        const annulee = await this.db.marketOrder.findFirst({ where: { id: r.id, shopId, status: 'annulee', cancelledBy: { not: null } }, select: { id: true } });
        if (annulee) {
          await this.db.$transaction((tx) => this.ecrireServeur(tx, shopId, [{ table: 'orders', id: r.id, donnees: { ...o, status: 'annulee', updated_at: dakar() } }]));
          continue;
        }
      }
      await this.db.$transaction((tx) => this.agenda.projeter(tx, shopId, r.id, o, r.deleted));
      if (o.source !== 'market') continue;
      // Rendez-vous déplacé ou location rendue : le client le voit aussi.
      if (o.start_at) await this.db.marketOrder.updateMany({ where: { id: r.id, shopId }, data: { startAt: lireDate(o.start_at), endAt: lireDate(o.end_at), returnedAt: lireDate(o.returned_at) } });
      if (!ETATS_COMMANDE.has(status)) continue;
      await this.db.$transaction(async (tx) => {
        // Une commande remise l'est définitivement : repasser en « annulée » n'efface pas la commission.
        const { count } = await tx.marketOrder.updateMany({ where: { id: r.id, shopId, status: { notIn: ['livree', status] } }, data: { status, statusAt: new Date(), cancelledBy: null } });
        if (count && status === 'livree') await this.facturation.commission(tx, await tx.marketOrder.findUniqueOrThrow({ where: { id: r.id } }));
      });
    }
  }

  async tirer(a: Acteur, appareil: string | undefined, depuis: number, limite: number) {
    const vendeur = a.role === 'VENDEUR';
    const take = Math.min(Math.max(limite || 500, 1), 1000);
    const rows = await this.db.syncRecord.findMany({ where: { shopId: a.shop, rev: { gt: depuis || 0 } }, orderBy: { rev: 'asc' }, take });
    const { rev: revBoutique, abonnement } = await this.abonnement(a.shop);
    const dernier = rows.length ? rows[rows.length - 1].rev : Math.max(depuis || 0, 0);
    if (appareil) await this.db.device.updateMany({ where: { id: appareil, shopId: a.shop }, data: { lastSyncAt: new Date() } });
    return {
      changements: rows
        .filter((r) => !(vendeur && LECTURE_INTERDITE_VENDEUR.has(r.table as Table)))
        .map((r) => ({ table: r.table, id: r.id, donnees: json(r.data, {}), modifieLe: r.updatedAt.toISOString(), supprime: r.deleted, rev: r.rev })),
      rev: rows.length === take ? dernier : Math.max(dernier, revBoutique),
      encore: rows.length === take,
      abonnement,
    };
  }

  /** Écritures faites par le serveur lui-même (commandes de la place de marché) : même chemin que l'appli. */
  async ecrireServeur(tx: Tx, shopId: string, lignes: { table: Table; id: string; donnees: Record<string, unknown> }[]) {
    let rev = await this.reserver(tx, shopId, lignes.length);
    const now = new Date();
    for (const l of lignes) {
      await tx.syncRecord.upsert({
        where: { shopId_table_id: { shopId, table: l.table, id: l.id } },
        create: { shopId, table: l.table, id: l.id, data: JSON.stringify({ ...l.donnees, id: l.id }), updatedAt: now, rev: rev++ },
        update: { data: JSON.stringify({ ...l.donnees, id: l.id }), updatedAt: now, rev: rev++ },
      });
    }
  }

  forbidIf(cond: boolean) {
    if (cond) throw new ForbiddenException();
  }
}
