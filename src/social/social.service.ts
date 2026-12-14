import { ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import { Client } from '../core/auth.guard';
import { json } from '../core/outils';
import { PrismaService } from '../core/prisma.service';
import { EN_VITRINE, PUBLIC_SHOP, VISIBLE, articlePublic, boutiquePublique } from '../market/vitrine';
import { PrixService } from '../prix/prix.service';

const PAR_PAGE = 12;
/** Publications notées pour le fil « Pour vous » ; au-delà, elles sont trop anciennes pour remonter. */
const CANDIDATS = 600;
/** Publications montrées au public : boutique ouverte, rien de retiré, et article encore en vente pour les automatiques. */
export const LISIBLE: Prisma.PostWhereInput = {
  hidden: false, moderated: false, shop: VISIBLE,
  OR: [{ auto: false }, { product: { ...EN_VITRINE, stock: { gt: 0 }, photoUrl: { not: null } } }],
};
const INCLURE = {
  shop: { select: PUBLIC_SHOP },
  product: { include: { shop: { select: PUBLIC_SHOP } } },
  _count: { select: { likes: true, comments: { where: { hidden: false } } } },
} satisfies Prisma.PostInclude;
type Ligne = Prisma.PostGetPayload<{ include: typeof INCLURE }>;

/** Prénom et initiale : un client n'expose ni son nom complet ni son numéro en commentant. */
export function nomPublic(nom: string) {
  const [prenom, ...reste] = nom.trim().split(/\s+/);
  const initiale = reste.at(-1)?.[0];
  return initiale ? `${prenom} ${initiale.toUpperCase()}.` : prenom;
}

/** Évite deux publications de suite de la même boutique quand c'est possible. */
function melanger<T extends { shopId: string }>(l: T[]) {
  const reste = [...l];
  const r: T[] = [];
  while (reste.length) {
    const i = reste.findIndex((x) => x.shopId !== r.at(-1)?.shopId);
    r.push(...reste.splice(Math.max(0, i), 1));
  }
  return r;
}

@Injectable()
export class SocialService implements OnModuleInit {
  private readonly log = new Logger('Fil');
  constructor(private readonly db: PrismaService, private readonly jwt: JwtService, private readonly tarification: PrixService) {}

  /** Les articles déjà en vitrine avant l'arrivée du fil y entrent, à la date de leur dernière mise à jour. */
  async onModuleInit() {
    try {
      const l = await this.db.marketProduct.findMany({ where: { published: true, photoUrl: { not: null } }, select: { id: true, shopId: true, updatedAt: true } });
      const deja = new Set((await this.db.post.findMany({ where: { auto: true }, select: { id: true } })).map((p) => p.id));
      const manque = l.filter((p) => !deja.has(p.id));
      if (manque.length) await this.db.post.createMany({ data: manque.map((p) => ({ id: p.id, shopId: p.shopId, productId: p.id, auto: true, createdAt: p.updatedAt })) });
    } catch (e) {
      this.log.warn(`Reprise des articles impossible : ${(e as Error).message}`);
    }
  }

  /** Le fil se lit sans compte ; avec un jeton valable, il montre aussi ce que le client aime et suit. */
  async lecteur(entete?: string): Promise<string | null> {
    if (!entete) return null;
    try {
      const c = await this.jwt.verifyAsync<Client>(entete.replace(/^Bearer /, ''));
      if (c.t !== 'client') return null;
      const k = await this.db.customer.findUnique({ where: { id: c.sub }, select: { tokenVersion: true, active: true } });
      return k?.active && k.tokenVersion === c.v ? c.sub : null;
    } catch {
      return null;
    }
  }

  async publier(l: Ligne[], moi: string | null) {
    const ids = l.map((p) => p.id);
    const boutiques = [...new Set(l.map((p) => p.shopId))];
    const [promos, aimees, suivies, derniers] = await Promise.all([
      this.tarification.actives(),
      moi ? this.db.postLike.findMany({ where: { customerId: moi, postId: { in: ids } }, select: { postId: true } }) : ([] as { postId: string }[]),
      moi ? this.db.follow.findMany({ where: { customerId: moi, shopId: { in: boutiques } }, select: { shopId: true } }) : ([] as { shopId: string }[]),
      this.db.postComment.findMany({ where: { postId: { in: ids }, hidden: false, parentId: null, customerId: { not: null } }, select: { postId: true, text: true, customer: { select: { name: true } } }, orderBy: { createdAt: 'desc' }, take: 200 }),
    ]);
    return l.map((p) => {
      const enVente = p.product && p.product.published && !p.product.hidden ? p.product : null;
      const photos = json<string[]>(p.photos, []);
      const dernier = derniers.find((c) => c.postId === p.id);
      return {
        id: p.id, auto: p.auto, texte: p.text, date: p.createdAt,
        photos: photos.length ? photos : enVente?.photoUrl ? [enVente.photoUrl] : [],
        article: enVente ? articlePublic(this.tarification, enVente, promos) : null,
        boutique: { ...boutiquePublique(p.shop), suivie: suivies.some((s) => s.shopId === p.shopId) },
        aime: aimees.some((a) => a.postId === p.id), aimes: p._count.likes, commentaires: p._count.comments,
        dernier: dernier ? { nom: nomPublic(dernier.customer!.name), texte: dernier.text } : null,
      };
    });
  }

  /**
   * Fil « Pour vous » : chaque publication reçoit une note, puis on évite deux fois de suite la même boutique.
   * Comptent : la fraîcheur, les réactions, les boutiques et les genres d'articles que le client aime, et la mise en
   * avant décidée par l'administration (boutique ou article « vedette »).
   * `marque` fige l'heure de la première page : la suite ne se mélange pas quand de nouvelles publications arrivent.
   */
  async pourVous(moi: string | null, marque?: string, avecSponsors = true) {
    const [h, n] = (marque ?? '').split('|').map(Number);
    const t = Number.isFinite(h) && h > 0 ? h : Date.now();
    const debut = Number.isInteger(n) && n > 0 ? n : 0;
    const [candidats, suivies, aimees] = await Promise.all([
      this.db.post.findMany({
        where: { AND: [LISIBLE, { createdAt: { lte: new Date(t) } }] }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: CANDIDATS,
        select: { id: true, shopId: true, createdAt: true, shop: { select: { featured: true, verifiedAt: true } }, product: { select: { featured: true, categoryKind: true } }, _count: INCLURE._count },
      }),
      moi ? this.db.follow.findMany({ where: { customerId: moi }, select: { shopId: true } }) : ([] as { shopId: string }[]),
      moi
        ? this.db.postLike.findMany({ where: { customerId: moi }, select: { post: { select: { shopId: true, product: { select: { categoryKind: true } } } } }, orderBy: { createdAt: 'desc' }, take: 60 })
        : ([] as { post: { shopId: string; product: { categoryKind: string | null } | null } }[]),
    ]);
    const suivi = new Set(suivies.map((x) => x.shopId));
    const proches = new Set(aimees.map((x) => x.post.shopId));
    const gouts = new Set(aimees.map((x) => x.post.product?.categoryKind).filter(Boolean));
    const note = (p: (typeof candidats)[number]) => {
      const jours = (t - p.createdAt.getTime()) / 864e5;
      let s = (1 + 0.6 * Math.log(1 + p._count.likes + 2 * p._count.comments)) / (1 + jours / 2) ** 1.1;
      if (p.shop.featured) s *= 2;
      if (p.product?.featured) s *= 1.6;
      if (p.shop.verifiedAt) s *= 1.1;
      if (suivi.has(p.shopId)) s *= 1.8;
      else if (proches.has(p.shopId)) s *= 1.3;
      if (p.product?.categoryKind && gouts.has(p.product.categoryKind)) s *= 1.3;
      return s;
    };
    const classe = melanger(candidats.map((p) => ({ id: p.id, shopId: p.shopId, note: note(p) })).sort((a, b) => b.note - a.note));
    const ids = classe.slice(debut, debut + PAR_PAGE).map((p) => p.id);
    const sponsors = !avecSponsors ? [] : await this.sponsors(debut === 0 ? 2 : 1, debut / PAR_PAGE);
    const lignes = await this.db.post.findMany({ where: { id: { in: [...ids, ...sponsors.map((s) => s.postId)] } }, include: INCLURE });
    const pub = await this.publier(lignes, moi);
    const page: (Awaited<ReturnType<SocialService['publier']>>[number] & { sponsor?: string })[] = ids.filter((id) => !sponsors.some((s) => s.postId === id)).flatMap((id) => pub.filter((p) => p.id === id));
    // Une place achetée en tête, une autre au milieu de chaque page. Elle porte toujours la mention « Sponsorisé ».
    sponsors.forEach((s, i) => {
      const p = pub.find((x) => x.id === s.postId);
      if (p) page.splice(Math.min(debut === 0 && i === 0 ? 0 : 6, page.length), 0, { ...p, sponsor: s.id });
    });
    const suite = debut + PAR_PAGE;
    return { publications: page, suite: suite < classe.length ? `${t}|${suite}` : null };
  }

  /** Places achetées en cours, la moins montrée par jour d'abord : chaque boutique a sa part d'affichages. */
  private async sponsors(nombre: number, page: number) {
    const t = new Date();
    const l = await this.db.sponsorship.findMany({ where: { startsAt: { lte: t }, endsAt: { gt: t }, post: LISIBLE } });
    const part = (s: (typeof l)[number]) => s.views / Math.max(0.05, (t.getTime() - s.startsAt.getTime()) / 864e5);
    const tri = l.sort((a, b) => part(a) - part(b));
    // Les pages suivantes montrent d'autres places que la première, et aucune si tout a déjà été vu.
    const debut = page === 0 ? 0 : page + 1;
    const choix = tri.slice(debut, debut + nombre);
    if (choix.length) await this.db.sponsorship.updateMany({ where: { id: { in: choix.map((s) => s.id) } }, data: { views: { increment: 1 } } });
    return choix;
  }

  /** Une page du fil, la plus récente d'abord. `avant` est la marque rendue par la page précédente. */
  async fil(moi: string | null, filtre: Prisma.PostWhereInput, avant?: string, mele = true) {
    const [date, id] = (avant ?? '').split('|');
    const d = new Date(date);
    const suite: Prisma.PostWhereInput = avant && !Number.isNaN(d.getTime()) ? { OR: [{ createdAt: { lt: d } }, { createdAt: d, id: { lt: id ?? '' } }] } : {};
    const l = await this.db.post.findMany({ where: { AND: [LISIBLE, filtre, suite] }, include: INCLURE, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: PAR_PAGE });
    const fin = l.at(-1);
    return { publications: await this.publier(mele ? melanger(l) : l, moi), suite: l.length === PAR_PAGE ? `${fin!.createdAt.toISOString()}|${fin!.id}` : null };
  }

  async une(id: string, moi: string | null) {
    const p = await this.db.post.findFirst({ where: { id, AND: LISIBLE }, include: INCLURE });
    if (!p) throw new NotFoundException('Publication introuvable ou retirée');
    return (await this.publier([p], moi))[0];
  }

  /** Les publications des sept derniers jours, par boutique ; les boutiques suivies d'abord. */
  async stories(moi: string | null) {
    const l = await this.db.post.findMany({ where: { AND: [LISIBLE, { createdAt: { gte: new Date(Date.now() - 7 * 864e5) } }] }, include: INCLURE, orderBy: { createdAt: 'desc' }, take: 150 });
    const groupes = new Map<string, Awaited<ReturnType<SocialService['publier']>>>();
    for (const p of await this.publier(l, moi)) {
      if (!p.photos.length) continue;
      const g = groupes.get(p.boutique.id) ?? [];
      if (g.length < 8) g.push(p);
      groupes.set(p.boutique.id, g);
    }
    // Dans une story, on regarde du plus ancien au plus récent.
    return [...groupes.values()].map((g) => ({ boutique: g[0].boutique, publications: g.reverse() })).sort((a, b) => Number(b.boutique.suivie) - Number(a.boutique.suivie)).slice(0, 30);
  }

  async boutique(slug: string) {
    const s = await this.db.shop.findFirst({ where: { slug, ...VISIBLE }, select: { id: true, name: true } });
    if (!s) throw new NotFoundException('Boutique introuvable');
    return s;
  }

  /** Fil de discussion d'une publication ; `boutique` voit aussi ce qu'elle a masqué. */
  async commentaires(postId: string, moi: string | null, boutique = false) {
    const l = await this.db.postComment.findMany({
      where: { postId, ...(boutique ? {} : { hidden: false }) },
      include: { customer: { select: { name: true } }, post: { select: { shop: { select: { name: true, logoUrl: true } } } } },
      orderBy: { createdAt: 'desc' }, take: 300,
    });
    const un = (c: (typeof l)[number]) => ({
      id: c.id, texte: c.text, date: c.createdAt, deBoutique: !c.customerId, nom: c.customer ? nomPublic(c.customer.name) : c.post.shop.name,
      logo: c.customerId ? null : c.post.shop.logoUrl, moi: !!moi && c.customerId === moi, ...(boutique ? { masque: c.hidden } : {}),
    });
    // Une réponse disparaît avec le commentaire auquel elle répond.
    return l.filter((c) => !c.parentId).map((c) => ({ ...un(c), reponses: l.filter((r) => r.parentId === c.id).reverse().map(un) }));
  }

  async postDe(shopId: string, id: string) {
    const p = await this.db.post.findUnique({ where: { id } });
    if (!p) throw new NotFoundException('Publication introuvable');
    if (p.shopId !== shopId) throw new ForbiddenException();
    return p;
  }

  /** Les publications d'une boutique, pour elle-même : celles qui attendent une réponse sont signalées. */
  async deLaBoutique(shopId: string, avant?: string) {
    const d = new Date(avant ?? '');
    const l = await this.db.post.findMany({
      where: { shopId, hidden: false, OR: [{ auto: false }, { product: { published: true, photoUrl: { not: null } } }], ...(Number.isNaN(d.getTime()) ? {} : { createdAt: { lt: d } }) },
      include: INCLURE, orderBy: { createdAt: 'desc' }, take: 30,
    });
    const coms = await this.db.postComment.findMany({ where: { postId: { in: l.map((p) => p.id) }, hidden: false }, select: { id: true, postId: true, parentId: true, customerId: true } });
    const repondus = new Set(coms.filter((c) => !c.customerId).map((c) => c.parentId));
    const places = await this.db.sponsorship.findMany({ where: { postId: { in: l.map((p) => p.id) } }, orderBy: { endsAt: 'desc' } });
    const attente = await this.db.payment.findMany({ where: { shopId, kind: 'sponsor', status: 'attente' }, select: { postId: true } });
    const bilan = (id: string) => {
      const x = places.filter((s) => s.postId === id);
      if (!x.length) return null;
      return { actif: x[0].endsAt > new Date(), jusquau: x[0].endsAt, vues: x.reduce((s, y) => s + y.views, 0), clics: x.reduce((s, y) => s + y.clicks, 0) };
    };
    return (await this.publier(l, null)).map((p, i) => ({
      ...p, sponsor: bilan(p.id), sponsorEnAttente: attente.some((x) => x.postId === p.id), retiree: l[i].moderated, aRepondre: coms.filter((c) => c.postId === p.id && c.customerId && !repondus.has(c.id)).length,
    }));
  }

  /** Réponses des boutiques à mes commentaires, et nouveautés des boutiques que je suis. */
  async activite(moi: string) {
    const depuis = new Date(Date.now() - 30 * 864e5);
    const miens = await this.db.postComment.findMany({ where: { customerId: moi }, select: { id: true }, orderBy: { createdAt: 'desc' }, take: 200 });
    const [reponses, suivies] = await Promise.all([
      this.db.postComment.findMany({ where: { parentId: { in: miens.map((c) => c.id) }, customerId: null, hidden: false, createdAt: { gte: depuis }, post: LISIBLE }, include: { post: { include: INCLURE } }, orderBy: { createdAt: 'desc' }, take: 30 }),
      this.db.post.findMany({ where: { AND: [LISIBLE, { createdAt: { gte: depuis }, shop: { followers: { some: { customerId: moi } } } }] }, include: INCLURE, orderBy: { createdAt: 'desc' }, take: 40 }),
    ]);
    const pub = await this.publier([...reponses.map((r) => r.post), ...suivies], moi);
    return [
      ...reponses.map((r, i) => ({ id: r.id, type: 'reponse', date: r.createdAt, texte: r.text, publication: pub[i] })),
      ...suivies.map((p, i) => ({ id: p.id, type: 'publication', date: p.createdAt, texte: p.text ?? p.product?.name ?? '', publication: pub[reponses.length + i] })),
    ].sort((a, b) => b.date.getTime() - a.date.getTime()).slice(0, 50);
  }
}
