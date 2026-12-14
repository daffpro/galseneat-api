import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { Prisma, Promotion } from '@prisma/client';
import { IsArray, IsBoolean, IsDateString, IsIn, IsInt, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { Administrateur, MoiAdmin, PourAdmin, Public } from '../core/auth.guard';
import { JournalService } from '../core/journal.service';
import { json, sansAccents } from '../core/outils';
import { PrismaService } from '../core/prisma.service';
import { FacturationService, PACKS } from '../facturation/facturation.service';
import { CommandesService } from '../market/commandes.service';
import { PrixService } from '../prix/prix.service';
import { RELANCE_H, sansReponseDepuis } from '../alertes/veille.service';
import { JournalAdminService } from './journal-admin.service';

const PAR_PAGE = 50;
const TYPES = ['plats', 'boissons', 'fruits', 'snacks', 'grillades', 'patisserie', 'epicerie', 'autre'];
const F = (n: number) => `${n.toLocaleString('fr-FR')} F`;
/** PostgreSQL distingue les majuscules, SQLite non : on essaie les écritures courantes. */
const ecritures = (m: string) => [...new Set([m, m.toLowerCase(), m.toUpperCase(), m[0].toUpperCase() + m.slice(1).toLowerCase()])];
const page = (p?: string) => Math.max(0, Math.floor(Number(p) || 1) - 1);

class TarifsDto {
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000) mensuel?: number;
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000) pack2?: number;
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000) pack3?: number;
  @IsOptional() @IsInt() @Min(0) @Max(50) commission?: number;
  @IsOptional() @IsInt() @Min(1) @Max(28) jourReglement?: number;
  @IsOptional() @IsInt() @Min(1) @Max(10_000) ventesTop?: number;
  @IsOptional() @IsInt() @Min(0) @Max(200) equipe?: number;
  @IsOptional() @IsInt() @Min(0) @Max(100_000) sponsorJour?: number;
}
class ArticleDto {
  /** Prix imposé sur la place de marché ; null pour revenir au prix de la boutique. */
  @ValidateIf((o) => o.prixFixe !== null && o.prixFixe !== undefined) @IsInt() @Min(5) @Max(100_000_000) prixFixe?: number | null;
  @IsOptional() @IsBoolean() compense?: boolean;
  @IsOptional() @IsBoolean() masque?: boolean;
  @IsOptional() @IsString() @MaxLength(200) motif?: string;
  @IsOptional() @IsBoolean() vedette?: boolean;
}
class PromotionDto {
  @IsString() @Length(3, 60) nom!: string;
  @IsIn(['market', 'code', 'abonnement']) type!: 'market' | 'code' | 'abonnement';
  @IsOptional() @IsString() @Matches(/^[A-Za-z0-9-]{3,30}$/, { message: 'Le code fait 3 à 30 lettres ou chiffres' }) code?: string;
  @IsOptional() @IsInt() @Min(1) @Max(90) pourcent?: number;
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000) prix?: number;
  @IsOptional() @IsIn(['tout', 'categorie', 'boutique', 'articles']) portee?: 'tout' | 'categorie' | 'boutique' | 'articles';
  @IsOptional() @IsArray() @IsString({ each: true }) @MaxLength(64, { each: true }) cibles?: string[];
  @IsOptional() @IsIn(['galseneat', 'boutique']) payeePar?: 'galseneat' | 'boutique';
  @IsOptional() @IsInt() @Min(0) @Max(10_000_000) minimum?: number;
  @ValidateIf((o) => o.limite !== null && o.limite !== undefined) @IsInt() @Min(1) @Max(1_000_000) limite?: number | null;
  @IsOptional() @IsBoolean() banniere?: boolean;
  @IsDateString() debut!: string;
  @IsDateString() fin!: string;
}
class ActifDto {
  @IsBoolean() actif!: boolean;
}
class MotifDto {
  @IsString() @Length(3, 200) motif!: string;
}
class AnnonceDto {
  @IsString() @MaxLength(140) texte!: string;
  @IsOptional() @Matches(/^(\/[A-Za-z0-9/?=&_%-]*)?$/, { message: 'Le lien doit être une page du site, par exemple /catalogue' }) lien?: string;
}

const BOUTIQUE = { select: { id: true, name: true, marketEnabled: true, marketSuspended: true } } as const;
type ArticleAdmin = Prisma.MarketProductGetPayload<{ include: { shop: typeof BOUTIQUE } }>;

/** Tarifs affichés sur le site public : ceux que l'administration a fixés. */
@Controller('tarifs')
export class TarifsController {
  constructor(private readonly facturation: FacturationService, private readonly prix: PrixService) {}

  @Public()
  @Get()
  async tarifs() {
    const t = await this.facturation.tarifs();
    const m = await this.prix.mensuel(t.mensuel, null);
    const packs = await Promise.all(PACKS.map(async (k) => ({ numero: k, ...(await this.facturation.prixPack(k, null)) })));
    return { ...t, mensuel: m.prix, mensuelAvant: m.avant, promo: m.promo, packs };
  }
}

/** Gestion de la place de marché par la plateforme : tarifs, promotions, articles, commandes, clients. */
@PourAdmin()
@Controller('admin')
export class GestionController {
  constructor(
    private readonly db: PrismaService,
    private readonly facturation: FacturationService,
    private readonly prix: PrixService,
    private readonly gestion: CommandesService,
    private readonly journal: JournalService,
    private readonly trace: JournalAdminService,
  ) {}

  // ───────────── Tarifs
  @Get('tarifs')
  tarifs() {
    return this.facturation.tarifs(true);
  }

  @Patch('tarifs')
  async majTarifs(@MoiAdmin() m: Administrateur, @Body() b: TarifsDto) {
    const avant = { ...(await this.facturation.tarifs(true)) };
    const apres = await this.facturation.majTarifs(b);
    const faits = (Object.keys(avant) as (keyof typeof avant)[]).filter((k) => avant[k] !== apres[k]).map((k) => `${k} ${avant[k]} → ${apres[k]}`);
    if (faits.length) await this.trace.ecrire(m, 'tarifs', `Tarifs : ${faits.join(', ')}`);
    return apres;
  }

  @Get('annonce')
  async annonce() {
    const r = await this.db.setting.findUnique({ where: { key: 'annonce' } });
    return json<{ texte: string; lien: string } | null>(r?.value, null) ?? { texte: '', lien: '' };
  }

  @Patch('annonce')
  async majAnnonce(@MoiAdmin() m: Administrateur, @Body() b: AnnonceDto) {
    const v = { texte: b.texte.trim(), lien: b.lien ?? '' };
    const value = v.texte ? JSON.stringify(v) : '';
    await this.db.setting.upsert({ where: { key: 'annonce' }, create: { key: 'annonce', value }, update: { value } });
    await this.trace.ecrire(m, 'annonce', v.texte ? `Annonce du Market : « ${v.texte} »` : 'Annonce du Market retirée');
    return v;
  }

  // ───────────── Promotions
  @Get('promotions')
  async promotions() {
    const l = await this.db.promotion.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
    const boutiques = await this.db.shop.findMany({ where: { id: { in: l.filter((p) => p.scope === 'boutique').map((p) => p.target) } }, select: { id: true, name: true } });
    return l.map((p) => this.promo(p, boutiques));
  }

  private promo(p: Promotion, boutiques: { id: string; name: string }[] = []) {
    const t = new Date();
    return {
      id: p.id, nom: p.name, type: p.kind, code: p.code, pourcent: p.percent, prix: p.price, portee: p.scope,
      cibles: p.target ? p.target.split(',') : [], cibleNom: boutiques.find((b) => b.id === p.target)?.name ?? null,
      payeePar: p.paidBy, minimum: p.minTotal, limite: p.maxUses, utilisations: p.uses, banniere: p.banner, debut: p.startsAt, fin: p.endsAt,
      etat: !p.active ? 'arretee' : p.endsAt <= t ? 'terminee' : p.startsAt > t ? 'prevue' : 'encours',
    };
  }

  private async donneesPromo(b: PromotionDto, id?: string) {
    const debut = new Date(b.debut), fin = new Date(b.fin);
    if (fin <= debut) throw new BadRequestException('La fin doit venir après le début');
    const abo = b.type === 'abonnement';
    if (abo ? b.prix === undefined && !b.pourcent : !b.pourcent) throw new BadRequestException('Indiquez la réduction');
    const code = b.type === 'code' ? b.code?.trim().toUpperCase() : null;
    if (b.type === 'code' && !code) throw new BadRequestException('Indiquez le code à donner aux clients');
    if (code && (await this.db.promotion.findFirst({ where: { code, id: { not: id ?? '' } } }))) throw new ConflictException('Ce code existe déjà');
    const scope = abo ? 'tout' : (b.portee ?? 'tout');
    const cibles = [...new Set(b.cibles ?? [])].filter(Boolean);
    if (scope !== 'tout' && !cibles.length) throw new BadRequestException('Choisissez à quoi la promotion s’applique');
    if (scope === 'categorie' && !TYPES.includes(cibles[0])) throw new BadRequestException('Catégorie inconnue');
    if (scope === 'boutique' && !(await this.db.shop.findUnique({ where: { id: cibles[0] }, select: { id: true } }))) throw new BadRequestException('Boutique introuvable');
    if (scope === 'articles' && (await this.db.marketProduct.count({ where: { id: { in: cibles } } })) !== cibles.length) throw new BadRequestException('Un article choisi n’existe plus');
    return {
      name: b.nom.trim(), kind: b.type, code, percent: abo && b.prix !== undefined ? 0 : (b.pourcent ?? 0), price: abo ? (b.prix ?? null) : null,
      scope, target: scope === 'tout' ? '' : scope === 'articles' ? cibles.join(',') : cibles[0],
      paidBy: abo ? 'galseneat' : (b.payeePar ?? 'galseneat'),
      minTotal: b.type === 'code' ? (b.minimum ?? 0) : 0, maxUses: b.type === 'code' ? (b.limite ?? null) : null,
      banner: b.banniere ?? true, startsAt: debut, endsAt: fin,
    };
  }

  @Post('promotions')
  async creerPromo(@MoiAdmin() m: Administrateur, @Body() b: PromotionDto) {
    const p = await this.db.promotion.create({ data: await this.donneesPromo(b) });
    this.prix.oublier();
    await this.trace.ecrire(m, 'promotion', `Promotion « ${p.name} » créée : ${p.price !== null ? `${F(p.price)} par mois` : `−${p.percent} %`}${p.code ? `, code ${p.code}` : ''}`);
    return this.promo(p);
  }

  @Patch('promotions/:id')
  async majPromo(@MoiAdmin() m: Administrateur, @Param('id') id: string, @Body() b: PromotionDto) {
    if (!(await this.db.promotion.findUnique({ where: { id } }))) throw new NotFoundException('Promotion introuvable');
    const p = await this.db.promotion.update({ where: { id }, data: await this.donneesPromo(b, id) });
    this.prix.oublier();
    await this.trace.ecrire(m, 'promotion', `Promotion « ${p.name} » modifiée`);
    return this.promo(p);
  }

  @HttpCode(200)
  @Post('promotions/:id/etat')
  async etatPromo(@MoiAdmin() m: Administrateur, @Param('id') id: string, @Body() b: ActifDto) {
    const { count } = await this.db.promotion.updateMany({ where: { id }, data: { active: b.actif } });
    if (!count) throw new NotFoundException('Promotion introuvable');
    this.prix.oublier();
    const p = await this.db.promotion.findUniqueOrThrow({ where: { id } });
    await this.trace.ecrire(m, 'promotion', `Promotion « ${p.name} » ${b.actif ? 'relancée' : 'arrêtée'}`);
    return this.promo(p);
  }

  /** Une promotion déjà utilisée reste dans l'historique : on l'arrête, on ne la supprime pas. */
  @Delete('promotions/:id')
  async supprimerPromo(@MoiAdmin() m: Administrateur, @Param('id') id: string) {
    const p = await this.db.promotion.findUnique({ where: { id } });
    if (!p) throw new NotFoundException('Promotion introuvable');
    if (p.uses) throw new BadRequestException('Cette promotion a déjà servi : arrêtez-la plutôt');
    await this.db.promotion.delete({ where: { id } });
    this.prix.oublier();
    await this.trace.ecrire(m, 'promotion', `Promotion « ${p.name} » supprimée`);
    return { ok: true };
  }

  // ───────────── Articles
  @Get('articles')
  async articles(@Query('q') q?: string, @Query('filtre') filtre?: string, @Query('type') type?: string, @Query('boutique') boutique?: string, @Query('page') p?: string) {
    const et: Prisma.MarketProductWhereInput[] = sansAccents(q ?? '').trim().split(/\s+/).filter(Boolean).map((x) => ({ searchText: { contains: x } }));
    if (filtre === 'promo') et.push(await this.prix.filtrePromo());
    const where: Prisma.MarketProductWhereInput = {
      AND: et, categoryKind: type || undefined, shopId: boutique || undefined,
      ...(filtre === 'fixe' ? { adminPrice: { not: null } } : {}),
      ...(filtre === 'masque' ? { hidden: true } : {}),
      ...(filtre === 'vedette' ? { featured: true } : {}),
      ...(filtre === 'rupture' ? { stock: 0, published: true } : {}),
    };
    const [total, l, promos] = await Promise.all([
      this.db.marketProduct.count({ where }),
      this.db.marketProduct.findMany({ where, include: { shop: BOUTIQUE }, orderBy: { updatedAt: 'desc' }, skip: page(p) * PAR_PAGE, take: PAR_PAGE }),
      this.prix.actives(),
    ]);
    return { total, page: page(p) + 1, parPage: PAR_PAGE, lignes: l.map((a) => this.article(a, promos)) };
  }

  private article(a: ArticleAdmin, promos: Promotion[]) {
    const p = this.prix.prix(a, a.price, promos);
    return {
      id: a.id, nom: a.name, photo: a.photoUrl, type: a.categoryKind, stock: a.stock, publie: a.published, masque: a.hidden, motif: a.hiddenReason, vedette: a.featured, genre: a.kind,
      prixBoutique: a.price, prixFixe: a.adminPrice, compense: a.adminPriceCovered, prix: p.prix, promo: p.promo?.name ?? null,
      enVitrine: a.published && !a.hidden && a.shop.marketEnabled && !a.shop.marketSuspended, boutique: { id: a.shop.id, name: a.shop.name },
    };
  }

  @Patch('articles/:id')
  async majArticle(@MoiAdmin() m: Administrateur, @Param('id') id: string, @Body() b: ArticleDto) {
    const a = await this.db.marketProduct.findUnique({ where: { id } });
    if (!a) throw new NotFoundException('Article introuvable');
    const motif = b.motif?.trim();
    if (b.masque && !motif) throw new BadRequestException('Indiquez le motif : la boutique le lira');
    const faits: string[] = [];
    if (b.prixFixe !== undefined && b.prixFixe !== a.adminPrice) faits.push(b.prixFixe === null ? 'prix rendu à la boutique' : `prix fixé à ${F(b.prixFixe)}${b.compense ? ', écart payé par GalsenEAT' : ''}`);
    if (b.masque !== undefined && b.masque !== a.hidden) faits.push(b.masque ? `retiré du Market (${motif})` : 'remis sur le Market');
    if (b.vedette !== undefined && b.vedette !== a.featured) faits.push(b.vedette ? 'mis en vedette' : 'retiré des vedettes');
    const n = await this.db.marketProduct.update({
      where: { id },
      data: {
        adminPrice: b.prixFixe, adminPriceCovered: b.prixFixe === null ? false : b.compense,
        ...(b.prixFixe === undefined && b.compense === undefined ? {} : { adminPriceRef: b.prixFixe === null ? null : Math.max(a.price, ...json<{ price: number }[]>(a.variants, []).map((v) => v.price)) }),
        featured: b.vedette,
        ...(b.masque === undefined ? {} : { hidden: b.masque, hiddenReason: b.masque ? motif : null }),
      },
      include: { shop: BOUTIQUE },
    });
    if (faits.length) {
      const texte = `« ${a.name} » : ${faits.join(', ')}`;
      await this.trace.ecrire(m, 'article', `${texte} · ${n.shop.name}`);
      await this.journal.ecrire({ shopId: a.shopId, action: 'market.article_plateforme', entity: 'products', entityId: id, summary: `${texte} par GalsenEAT` });
    }
    return this.article(n, await this.prix.actives());
  }

  // ───────────── Commandes
  @Get('commandes')
  async commandes(@Query('q') q?: string, @Query('statut') statut?: string, @Query('client') client?: string, @Query('page') p?: string) {
    const mot = q?.trim();
    const where: Prisma.MarketOrderWhereInput = {
      customerId: client || undefined,
      ...(statut === 'sansreponse' ? sansReponseDepuis(RELANCE_H) : statut === 'encours' ? { status: { in: ['recue', 'preparation', 'prete'] }, receivedAt: null } : statut ? { status: statut } : {}),
      ...(mot ? { OR: [{ number: { contains: mot.toUpperCase() } }, { customer: { phone: { contains: mot.replace(/\s/g, '') } } }, ...ecritures(mot).flatMap((x) => [{ customer: { name: { contains: x } } }, { shop: { name: { contains: x } } }])] } : {}),
    };
    const [total, l] = await Promise.all([
      this.db.marketOrder.count({ where }),
      this.db.marketOrder.findMany({
        where, include: { customer: { select: { id: true, name: true, phone: true } }, shop: { select: { id: true, name: true, phone: true } } },
        orderBy: { createdAt: statut === 'sansreponse' ? 'asc' : 'desc' }, skip: page(p) * PAR_PAGE, take: PAR_PAGE,
      }),
    ]);
    return {
      total, page: page(p) + 1, parPage: PAR_PAGE,
      lignes: l.map((o) => ({
        annuleePar: o.cancelledBy, id: o.id, numero: o.number, statut: o.status, remise: o.delivery, adresse: o.address, note: o.note, total: o.total, reduction: o.discount, partGalsenEAT: o.platformShare, code: o.promo,
        genre: o.kind, debut: o.startAt, fin: o.endAt, renduLe: o.returnedAt, caution: o.caution, deplacement: o.travelFee,
        articles: json<unknown[]>(o.items, []), recueLe: o.receivedAt, date: o.createdAt, client: { ...o.customer, phone: /^\d+$/.test(o.customer.phone) ? o.customer.phone : null }, boutique: o.shop,
      })),
    };
  }

  @HttpCode(200)
  @Post('commandes/:id/annuler')
  async annulerCommande(@MoiAdmin() m: Administrateur, @Param('id') id: string, @Body() b: MotifDto) {
    const o = await this.gestion.annuler(id, `Annulée par GalsenEAT : ${b.motif.trim()}`, 'admin');
    await this.trace.ecrire(m, 'commande', `Commande ${o.number} annulée : ${b.motif.trim()}`);
    return { ok: true };
  }

  /** Le client a confirmé de vive voix avoir été servi : la commission devient due. */
  @HttpCode(200)
  @Post('commandes/:id/remise')
  async remiseCommande(@MoiAdmin() m: Administrateur, @Param('id') id: string) {
    const o = await this.gestion.confirmer(id, 'Remise constatée par GalsenEAT');
    await this.trace.ecrire(m, 'commande', `Commande ${o.number} déclarée remise`);
    return { ok: true };
  }

  // ───────────── Clients
  @Get('clients')
  async clients(@Query('q') q?: string, @Query('page') p?: string) {
    const mot = q?.trim();
    const where: Prisma.CustomerWhereInput = { deletedAt: null, ...(mot ? { OR: [{ phone: { contains: mot.replace(/\s/g, '') } }, ...ecritures(mot).map((x) => ({ name: { contains: x } }))] } : {}) };
    const [total, l] = await Promise.all([
      this.db.customer.count({ where }),
      this.db.customer.findMany({ where, select: { id: true, name: true, phone: true, city: true, active: true, createdAt: true }, orderBy: { createdAt: 'desc' }, skip: page(p) * PAR_PAGE, take: PAR_PAGE }),
    ]);
    const t = await this.db.marketOrder.groupBy({ by: ['customerId', 'status'], where: { customerId: { in: l.map((c) => c.id) } }, _sum: { total: true }, _count: true });
    return {
      total, page: page(p) + 1, parPage: PAR_PAGE,
      lignes: l.map((c) => {
        const x = t.filter((y) => y.customerId === c.id);
        const bonnes = x.filter((y) => y.status !== 'annulee');
        const nombre = (z: typeof x) => z.reduce((s, y) => s + y._count, 0);
        return { ...c, commandes: nombre(bonnes), annulees: nombre(x) - nombre(bonnes), achats: bonnes.reduce((s, y) => s + (y._sum.total ?? 0), 0) };
      }),
    };
  }

  @Patch('clients/:id')
  async majClient(@MoiAdmin() m: Administrateur, @Param('id') id: string, @Body() b: ActifDto) {
    const { count } = await this.db.customer.updateMany({ where: { id, deletedAt: null }, data: { active: b.actif, ...(b.actif ? {} : { tokenVersion: { increment: 1 } }) } });
    if (!count) throw new NotFoundException('Client introuvable');
    const c = await this.db.customer.findUniqueOrThrow({ where: { id } });
    await this.trace.ecrire(m, 'client', `Client ${c.name} (${c.phone}) ${b.actif ? 'rétabli' : 'suspendu'}`);
    return { ok: true };
  }

  // ───────────── Activité
  @Get('journal')
  async lireJournal(@Query('page') p?: string) {
    const [total, l] = await Promise.all([this.db.adminLog.count(), this.db.adminLog.findMany({ orderBy: { id: 'desc' }, skip: page(p) * PAR_PAGE, take: PAR_PAGE })]);
    return { total, page: page(p) + 1, parPage: PAR_PAGE, lignes: l.map((x) => ({ id: x.id, qui: x.adminName, action: x.action, resume: x.summary, date: x.at })) };
  }

  /** Commandes des 30 derniers jours et meilleures boutiques. */
  @Get('activite')
  async activite() {
    const debut = new Date(new Date().toISOString().slice(0, 10));
    debut.setUTCDate(debut.getUTCDate() - 29);
    const [l, commandesEnCours, clients, articles, livreurs] = await Promise.all([
      this.db.marketOrder.findMany({ where: { createdAt: { gte: debut }, status: { not: 'annulee' } }, select: { total: true, createdAt: true, shopId: true, shop: { select: { name: true } } } }),
      this.db.marketOrder.count({ where: { status: { in: ['recue', 'preparation', 'prete'] }, receivedAt: null } }),
      this.db.customer.count({ where: { deletedAt: null } }),
      this.db.marketProduct.count({ where: { published: true, hidden: false, stock: { gt: 0 }, shop: { marketEnabled: true, active: true, marketSuspended: false } } }),
      this.db.courier.count({ where: { active: true } }),
    ]);
    const jours = Array.from({ length: 30 }, (_, i) => {
      const d = new Date(debut);
      d.setUTCDate(d.getUTCDate() + i);
      return { jour: d.toISOString().slice(0, 10), total: 0, commandes: 0 };
    });
    const parBoutique = new Map<string, { id: string; nom: string; total: number; commandes: number }>();
    for (const o of l) {
      const j = jours.find((x) => x.jour === o.createdAt.toISOString().slice(0, 10));
      const b = parBoutique.get(o.shopId) ?? { id: o.shopId, nom: o.shop.name, total: 0, commandes: 0 };
      parBoutique.set(o.shopId, b);
      for (const x of j ? [j, b] : [b]) {
        x.total += o.total;
        x.commandes++;
      }
    }
    return { jours, meilleures: [...parBoutique.values()].sort((a, b) => b.total - a.total).slice(0, 5), commandesEnCours, clients, articles, livreurs };
  }
}
