import { BadRequestException, Injectable } from '@nestjs/common';
import { Promotion } from '@prisma/client';
import { json } from '../core/outils';
import { PrismaService } from '../core/prisma.service';

export type Declinaison = { id: string; size: string; color: string; price: number; stock: number; duree?: number };
export type ArticlePrix = { id: string; shopId: string; categoryKind: string | null; price: number; variants: string; adminPrice: number | null; adminPriceCovered: boolean; adminPriceRef: number | null };
export type Prix = { prix: number; avant: number; part: number; promo: Promotion | null };

const DUREE_CACHE = 10_000;
/** Prix réduit, arrondi aux 5 F inférieurs (il n'y a pas de pièce plus petite en usage). */
const reduire = (prix: number, pourcent: number) => Math.floor((prix * (100 - pourcent)) / 100 / 5) * 5;

/** Le prix payé sur la place de marché : prix boutique, remplacé par le prix fixé par GalsenEAT, puis la meilleure promotion. */
@Injectable()
export class PrixService {
  private promos: Promotion[] = [];
  private luLe = 0;
  constructor(private readonly db: PrismaService) {}

  oublier() {
    this.luLe = 0;
  }

  async actives(): Promise<Promotion[]> {
    if (Date.now() - this.luLe > DUREE_CACHE) {
      this.promos = await this.db.promotion.findMany({ where: { active: true, endsAt: { gt: new Date() } } });
      this.luLe = Date.now();
    }
    const t = new Date();
    return this.promos.filter((p) => p.startsAt <= t && p.endsAt > t);
  }

  concerne(p: Promotion, a: { id: string; shopId: string; categoryKind: string | null }) {
    if (p.scope === 'categorie') return p.target === a.categoryKind;
    if (p.scope === 'boutique') return p.target === a.shopId;
    if (p.scope === 'articles') return p.target.split(',').includes(a.id);
    return true;
  }

  /** Filtre Prisma des articles concernés par au moins une promotion automatique. */
  async filtrePromo() {
    const l = (await this.actives()).filter((p) => p.kind === 'market');
    return {
      OR: l.length
        ? l.map((p) => (p.scope === 'categorie' ? { categoryKind: p.target } : p.scope === 'boutique' ? { shopId: p.target } : p.scope === 'articles' ? { id: { in: p.target.split(',') } } : { price: { gte: 0 } }))
        : [{ id: 'aucun' }],
    };
  }

  /** `code` : promotion saisie par le client, retenue seulement si elle est plus avantageuse. */
  prix(a: ArticlePrix, prixBoutique: number, promos: Promotion[], code?: Promotion | null): Prix {
    const base = a.adminPrice ?? prixBoutique;
    let r: Prix = { prix: base, avant: base, part: 0, promo: null };
    for (const p of [...promos.filter((x) => x.kind === 'market'), ...(code ? [code] : [])]) {
      if (!this.concerne(p, a)) continue;
      const prix = reduire(base, p.percent);
      if (prix < r.prix) r = { prix, avant: base, part: p.paidBy === 'galseneat' ? base - prix : 0, promo: p };
    }
    if (a.adminPrice !== null && a.adminPriceCovered) r.part += Math.max(0, Math.min(prixBoutique, a.adminPriceRef ?? prixBoutique) - a.adminPrice);
    if (a.adminPrice !== null && prixBoutique > r.avant) r.avant = prixBoutique;
    return r;
  }

  /** Déclinaisons avec leur prix final, et le prix d'appel de l'article. */
  article(a: ArticlePrix, promos: Promotion[]) {
    const variantes = json<Declinaison[]>(a.variants, []).map((v) => {
      const p = this.prix(a, v.price, promos);
      return { ...v, stock: Math.min(v.stock, 20), price: p.prix, avant: p.avant > p.prix ? p.avant : null };
    });
    const p = this.prix(a, a.price, promos);
    return {
      prix: p.prix, prixAvant: p.avant > p.prix ? p.avant : null,
      promo: p.promo ? { nom: p.promo.name, pourcent: p.promo.percent, fin: p.promo.endsAt } : null,
      variantes,
    };
  }

  async code(brut: string | undefined, clientId?: string): Promise<Promotion | null> {
    const code = brut?.trim().toUpperCase();
    if (!code) return null;
    const p = (await this.actives()).find((x) => x.kind === 'code' && x.code === code);
    if (!p) throw new BadRequestException('Ce code n’existe pas ou n’est plus valable');
    const { uses } = await this.db.promotion.findUniqueOrThrow({ where: { id: p.id }, select: { uses: true } });
    if (p.maxUses !== null && uses >= p.maxUses) throw new BadRequestException('Ce code a déjà été utilisé autant de fois que prévu');
    if (clientId && (await this.db.marketOrder.count({ where: { customerId: clientId, promo: code, status: { not: 'annulee' } } }))) throw new BadRequestException('Vous avez déjà utilisé ce code');
    return p;
  }

  /** Prix mensuel de l'abonnement pour une boutique : son tarif propre, sinon la promotion en cours, sinon le tarif général. */
  /** Prix mensuel d'un pack. Le prix propre à une boutique et le prix fixe d'une promotion ne visent que le Pack 1 ; un % vaut pour tous. */
  async mensuel(general: number, propre: number | null, pack = 1) {
    if (pack !== 1) propre = null;
    if (propre !== null) return { prix: propre, avant: propre < general ? general : null, promo: null as string | null };
    let r = { prix: general, avant: null as number | null, promo: null as string | null };
    for (const p of (await this.actives()).filter((x) => x.kind === 'abonnement')) {
      if (p.price != null && pack !== 1) continue;
      const prix = p.price ?? reduire(general, p.percent);
      if (prix < r.prix) r = { prix, avant: general, promo: p.name };
    }
    return r;
  }
}
