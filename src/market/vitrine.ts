import { CuisineHoraires, auMenu, etat, joursDe } from '../cuisine/cuisine';
import { Promotion } from '@prisma/client';
import { CHAMPS_BADGES, badges } from '../facturation/facturation.service';
import { json } from '../core/outils';
import { ArticlePrix, PrixService } from '../prix/prix.service';

/** Ce que le public voit d'une boutique et d'un article, au même endroit pour le catalogue et pour le fil. */
export const PUBLIC_SHOP = { id: true, slug: true, name: true, profile: true, city: true, address: true, phone: true, description: true, logoUrl: true, coverUrl: true, delivery: true, pickup: true, hours: true, closedDays: true, prepMinutes: true, deliveryFee: true, deliveryZones: true, minOrder: true, pausedUntil: true, ratingSum: true, ratingCount: true, ...CHAMPS_BADGES } as const;
export const EN_VITRINE = { published: true, hidden: false } as const;
/** Vitrine ouverte, non suspendue, et pas en pause faute de pack. */
export const VISIBLE = { marketEnabled: true, active: true, marketSuspended: false, marketPaused: false } as const;

type Notee = { ratingSum: number; ratingCount: number };
/** Moyenne sur 5, à une décimale ; null tant que personne n'a noté. */
export const moyenne = (x: Notee) => ({ note: x.ratingCount ? Math.round((x.ratingSum / x.ratingCount) * 10) / 10 : null, avis: x.ratingCount });

type BoutiqueVitrine = Parameters<typeof badges>[0] & Notee & CuisineHoraires & { deliveryFee: number; deliveryZones: string; minOrder: number };
/** Les badges, jamais la date de fin d'abonnement ni le nombre de commissions. */
export function boutiquePublique<T extends BoutiqueVitrine>(s: T) {
  const { subscriptionUntil, trialUntil, verifiedAt, plan, _count, ratingSum, ratingCount, hours, closedDays, prepMinutes, deliveryFee, deliveryZones, minOrder, pausedUntil, ...reste } = s;
  return {
    ...reste, badges: badges(s), ...moyenne(s), horaires: json<Record<string, [string, string] | null> | null>(hours, null), fermetures: json<string[]>(closedDays, []),
    service: etat(s), delaiPreparation: prepMinutes, fraisLivraison: deliveryFee, zones: json<string[]>(deliveryZones, []), minimum: minOrder,
  };
}

export type ArticleVitrine = ArticlePrix & { name: string; brand: string | null; category: string | null; description: string | null; photoUrl: string | null; stock: number; featured: boolean; kind: string; duration: number | null; place: string | null; travelFee: number | null; caution: number | null; days: string; shop: BoutiqueVitrine } & Notee;

export function articlePublic(tarification: PrixService, p: ArticleVitrine, promos: Promotion[]) {
  return {
    id: p.id, nom: p.name, marque: p.brand, categorie: p.category, type: p.categoryKind, description: p.description,
    photo: p.photoUrl, stock: p.stock, disponible: p.stock > 0, vedette: p.featured, ...tarification.article(p, promos),
    // service : « dès » ce prix, sur rendez-vous ; location : par jour.
    jours: joursDe(p.days), auMenu: auMenu(p.days),
    genre: p.kind, duree: p.duration, lieu: p.place, deplacement: p.travelFee, caution: p.caution, ...moyenne(p),
    boutique: boutiquePublique(p.shop),
  };
}

/** Ce que le panier doit savoir d'une cuisine : service, livraison et minimum, rien de plus. */
export function cuisinePublique(s: CuisineHoraires & { id: string; slug: string; name: string; delivery: boolean; pickup: boolean; deliveryFee: number; deliveryZones: string; minOrder: number }) {
  return {
    id: s.id, slug: s.slug, name: s.name, delivery: s.delivery, pickup: s.pickup,
    horaires: json<Record<string, [string, string] | null> | null>(s.hours, null), fermetures: json<string[]>(s.closedDays, []),
    service: etat(s), delaiPreparation: s.prepMinutes, fraisLivraison: s.deliveryFee, zones: json<string[]>(s.deliveryZones, []), minimum: s.minOrder,
  };
}
