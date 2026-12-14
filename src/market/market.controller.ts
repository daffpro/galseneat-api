import { auMenu, etat, joursDe, nomJour, plusTot, sertA } from '../cuisine/cuisine';
import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Ip, NotFoundException, Param, Patch, Post, Query, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsOptional, IsString, Length, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { comparer, hacher } from '../core/empreintes';
import { Prisma, Promotion } from '@prisma/client';
import { Client, MoiClient, PourClient, Public } from '../core/auth.guard';
import { PassageService } from '../core/passage.service';
import { ContreRobots } from '../core/robots';
import { ESSAIS_MAX, json, telephone, verifierMotDePasse, sansAccents } from '../core/outils';
import { essayer, leurrer } from '../core/essais';
import { PrismaService } from '../core/prisma.service';
import { LivraisonService } from '../livraison/livraison.service';
import { Declinaison, PrixService } from '../prix/prix.service';
import { CommandesService } from './commandes.service';
import { SuppressionService } from '../comptes/suppression.service';
import { LitigesService } from '../litiges/litiges.service';
import { ArticleVitrine, EN_VITRINE, PUBLIC_SHOP, VISIBLE, articlePublic, boutiquePublique, cuisinePublique } from './vitrine';

class InscriptionClientDto {
  @IsString() @Length(2, 80) nom!: string;
  @IsString() telephone!: string;
  @IsString() @Length(8, 100) motDePasse!: string;
  @IsOptional() @IsString() @MaxLength(160) adresse?: string;
  @IsOptional() @IsString() @MaxLength(60) ville?: string;
}
class NouveauMotDePasseDto {
  @IsString() @MaxLength(100) actuel!: string;
  @IsString() @Length(8, 100) nouveau!: string;
}
class SuppressionDto {
  @IsString() @MaxLength(100) motDePasse!: string;
}
class PassageClientDto {
  @IsString() @Length(20, 64) code!: string;
}
class ConnexionClientDto {
  @IsString() telephone!: string;
  @IsString() @MaxLength(100) motDePasse!: string;
}
class ProfilClientDto {
  @IsOptional() @IsString() @Length(2, 80) nom?: string;
  @IsOptional() @IsString() @MaxLength(160) adresse?: string;
  @IsOptional() @IsString() @MaxLength(60) ville?: string;
}
class LigneDto {
  @IsString() @Length(6, 64) produit!: string;
  @IsString() @Length(6, 64) variante!: string;
  @IsInt() @Min(1) @Max(50) qte!: number;
}
class RemiseDto {
  @IsString() @MaxLength(64) boutique!: string;
  @IsIn(['retrait', 'livraison']) remise!: 'retrait' | 'livraison';
}
class DevisDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(40) @ValidateNested({ each: true }) @Type(() => LigneDto) lignes!: LigneDto[];
  @IsOptional() @IsString() @MaxLength(30) code?: string;
}
class CommandeDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(40) @ValidateNested({ each: true }) @Type(() => LigneDto) lignes!: LigneDto[];
  @IsIn(['retrait', 'livraison']) remise!: 'retrait' | 'livraison';
  /** Choix différent pour certaines boutiques du panier. */
  @IsOptional() @IsArray() @ArrayMaxSize(40) @ValidateNested({ each: true }) @Type(() => RemiseDto) remises?: RemiseDto[];
  @IsOptional() @IsString() @MaxLength(30) code?: string;
  /** Total vu par le client : la commande est refusée si les prix ont changé entre-temps. */
  @IsOptional() @IsInt() @Min(0) total?: number;
  @IsOptional() @IsString() @MaxLength(200) adresse?: string;
  @IsOptional() @IsString() @MaxLength(400) note?: string;
  /** Heure souhaitée (ISO), dans les horaires de la cuisine ; vide = dès que possible. */
  @IsOptional() @IsString() @MaxLength(40) heure?: string;
}

const MON_AVIS = { select: { productId: true, stars: true, text: true, reply: true } } as const;

/** « rdv » ou « location » ; vide pour une commande d'articles, que les applis affichent comme un achat. */
const reservation = (kind: string) => (kind === 'article' ? null : kind);

@Controller('market')
export class MarketController {
  constructor(
    private readonly db: PrismaService,
    private readonly jwt: JwtService,
    private readonly livraison: LivraisonService,
    private readonly tarification: PrixService,
    private readonly gestion: CommandesService,
    private readonly litiges: LitigesService,
    private readonly suppression: SuppressionService,
    private readonly passages: PassageService,
  ) {}

  // ───────────── Catalogue public
  @Public()
  @Get('accueil')
  async accueil() {
    const article = { include: { shop: { select: PUBLIC_SHOP } }, take: 24 } as const;
    const [boutiques, nouveautes, prestations, vedettes, categories, promos, annonce] = await Promise.all([
      this.db.shop.findMany({ where: VISIBLE, select: { ...PUBLIC_SHOP, _count: { select: { products: { where: EN_VITRINE }, commissions: { where: { status: 'due' } } } } }, orderBy: [{ featured: 'desc' }, { updatedAt: 'desc' }], take: 100 }),
      this.db.marketProduct.findMany({ where: { ...EN_VITRINE, kind: 'article', stock: { gt: 0 }, shop: VISIBLE }, ...article, orderBy: { updatedAt: 'desc' } }),
      this.db.marketProduct.findMany({ where: { ...EN_VITRINE, kind: { not: 'article' }, stock: { gt: 0 }, shop: VISIBLE }, ...article, take: 12, orderBy: [{ featured: 'desc' }, { ratingSum: 'desc' }, { updatedAt: 'desc' }] }),
      this.db.marketProduct.findMany({ where: { ...EN_VITRINE, stock: { gt: 0 }, featured: true, shop: VISIBLE }, ...article, orderBy: { updatedAt: 'desc' } }),
      this.db.marketProduct.groupBy({ by: ['categoryKind'], where: { ...EN_VITRINE, stock: { gt: 0 }, shop: VISIBLE }, _count: true }),
      this.tarification.actives(),
      this.db.setting.findUnique({ where: { key: 'annonce' } }),
    ]);
    const boutiqueDe = new Map(boutiques.map((b) => [b.id, b.slug]));
    return {
      boutiques: boutiques.map((s) => ({ ...boutiquePublique(s), _count: { products: s._count.products } })),
      nouveautes: nouveautes.map((p) => this.produitPublic(p, promos)),
      prestations: prestations.map((p) => this.produitPublic(p, promos)),
      vedettes: vedettes.map((p) => this.produitPublic(p, promos)),
      categories: categories.filter((c) => c.categoryKind).map((c) => ({ kind: c.categoryKind, nombre: c._count })),
      // Un code n'est montré que si l'administration a choisi de l'afficher en bannière.
      promos: promos.filter((p) => p.banner && p.kind !== 'abonnement').map((p) => ({
        nom: p.name, pourcent: p.percent, code: p.code, fin: p.endsAt, minimum: p.minTotal, portee: p.scope,
        cible: p.scope === 'boutique' ? (boutiqueDe.get(p.target) ?? null) : p.scope === 'categorie' ? p.target : null,
      })),
      annonce: json<{ texte: string; lien: string } | null>(annonce?.value, null),
    };
  }

  @Public()
  @Get('produits')
  async produits(@Query('q') q?: string, @Query('categorie') categorie?: string, @Query('boutique') boutique?: string, @Query('tri') tri?: string, @Query('page') page?: string, @Query('min') min?: string, @Query('max') max?: string, @Query('dispo') dispo?: string, @Query('promo') promo?: string, @Query('genre') genre?: string) {
    const p = Math.max(1, Number(page) || 1);
    const mots = sansAccents(q ?? '').split(/\s+/).filter((m) => m.length > 1).slice(0, 5);
    const where: Prisma.MarketProductWhereInput = {
      ...EN_VITRINE,
      shop: { ...VISIBLE, ...(boutique ? { slug: boutique } : {}) },
      ...(categorie ? { categoryKind: categorie } : {}),
      ...(genre ? { kind: { in: genre.split(',') } } : {}),
      ...(dispo === '1' ? { stock: { gt: 0 } } : {}),
      AND: [...mots.map((m) => ({ searchText: { contains: m } })), ...(promo === '1' ? [await this.tarification.filtrePromo()] : [])],
    };
    const promos = await this.tarification.actives();
    const inclure = { shop: { select: PUBLIC_SHOP } } as const;
    const ordre: Prisma.MarketProductOrderByWithRelationInput[] = [...(tri === 'avis' ? [{ ratingSum: 'desc' as const }] : []), { featured: 'desc' }, { updatedAt: 'desc' }];
    const [mini, maxi] = [Number(min) || 0, Number(max) || Infinity];
    if (mini || maxi < Infinity || tri === 'prix' || tri === 'prix_desc') {
      // Le prix affiché dépend des promotions : on trie et on filtre sur lui, pas sur celui de la boutique.
      const tous = (await this.db.marketProduct.findMany({ where, select: { id: true, shopId: true, categoryKind: true, price: true, variants: true, adminPrice: true, adminPriceCovered: true, adminPriceRef: true, stock: true }, orderBy: ordre, take: 5000 }))
        .map((x) => ({ id: x.id, epuise: x.stock > 0 ? 0 : 1, prix: this.tarification.prix(x, x.price, promos).prix }))
        .filter((x) => x.prix >= mini && x.prix <= maxi)
        .sort((x, y) => x.epuise - y.epuise || (tri === 'prix' ? x.prix - y.prix : tri === 'prix_desc' ? y.prix - x.prix : 0));
      const ids = tous.slice((p - 1) * 24, p * 24).map((x) => x.id);
      const lignes = await this.db.marketProduct.findMany({ where: { id: { in: ids } }, include: inclure });
      return { total: tous.length, page: p, produits: ids.flatMap((id) => lignes.filter((x) => x.id === id)).map((x) => this.produitPublic(x, promos)) };
    }
    const dispoDabord = { ...where, stock: { gt: 0 } };
    const epuises = { ...where, stock: 0 };
    const nbDispo = await this.db.marketProduct.count({ where: dispoDabord });
    const nbEpuises = dispo === '1' ? 0 : await this.db.marketProduct.count({ where: epuises });
    const debut = (p - 1) * 24;
    const lignes = debut < nbDispo ? await this.db.marketProduct.findMany({ where: dispoDabord, include: inclure, orderBy: ordre, skip: debut, take: 24 }) : [];
    if (lignes.length < 24 && nbEpuises) {
      lignes.push(...(await this.db.marketProduct.findMany({ where: epuises, include: inclure, orderBy: ordre, skip: Math.max(0, debut - nbDispo), take: 24 - lignes.length })));
    }
    return { total: nbDispo + nbEpuises, page: p, produits: lignes.map((x) => this.produitPublic(x, promos)) };
  }

  @Public()
  @Get('produits/:id')
  async produit(@Param('id') id: string) {
    const p = await this.db.marketProduct.findFirst({ where: { id, ...EN_VITRINE, shop: VISIBLE }, include: { shop: { select: PUBLIC_SHOP } } });
    if (!p) throw new NotFoundException('Article introuvable ou retiré');
    const memeBoutique = await this.db.marketProduct.findMany({ where: { shopId: p.shopId, ...EN_VITRINE, stock: { gt: 0 }, id: { not: id } }, include: { shop: { select: PUBLIC_SHOP } }, orderBy: { updatedAt: 'desc' }, take: 8 });
    const promos = await this.tarification.actives();
    return { ...this.produitPublic(p, promos), autres: memeBoutique.map((x) => this.produitPublic(x, promos)) };
  }

  @Public()
  @Get('boutiques/:slug')
  async boutique(@Param('slug') slug: string) {
    const s = await this.db.shop.findFirst({ where: { slug, ...VISIBLE }, select: PUBLIC_SHOP });
    if (!s) throw new NotFoundException('Boutique introuvable');
    const produits = await this.db.marketProduct.findMany({ where: { shopId: s.id, ...EN_VITRINE }, include: { shop: { select: PUBLIC_SHOP } }, orderBy: [{ stock: 'desc' }, { updatedAt: 'desc' }] });
    const promos = await this.tarification.actives();
    return { ...boutiquePublique(s), produits: produits.map((x) => this.produitPublic(x, promos)) };
  }

  private produitPublic(p: ArticleVitrine, promos: Promotion[]) {
    return articlePublic(this.tarification, p, promos);
  }

  /** Articles du panier regroupés par boutique, au prix du moment (promotions et code compris). */
  private async chiffrer(demande: LigneDto[], code: Promotion | null) {
    const produits = await this.db.marketProduct.findMany({ where: { id: { in: [...new Set(demande.map((l) => l.produit))] }, ...EN_VITRINE, shop: VISIBLE }, include: { shop: true } });
    const promos = await this.tarification.actives();
    type Produit = (typeof produits)[number];
    const lire = (l: LigneDto) => {
      const p = produits.find((x) => x.id === l.produit);
      const v = p && json<Declinaison[]>(p.variants, []).find((x) => x.id === l.variante);
      return { p, v, qte: l.qte };
    };
    // Le montant minimum du code se calcule sur les articles concernés, avant réduction.
    if (code?.minTotal) {
      const eligible = demande.map(lire).filter((x) => x.p && x.v && this.tarification.concerne(code, x.p)).reduce((s, x) => s + (x.p!.adminPrice ?? x.v!.price) * x.qte, 0);
      if (eligible < code.minTotal) throw new BadRequestException(`Ce code demande ${code.minTotal.toLocaleString('fr-FR')} F d’achat minimum sur les articles concernés`);
    }
    return demande.map((l) => {
      const { p, v } = lire(l);
      return { demande: l, p: p as Produit | undefined, v, tarif: p && v ? this.tarification.prix(p, v.price, promos, code) : null };
    });
  }

  /** Vérifie un panier sans commander : prix à jour, stock, réduction du code. */
  @Public()
  @Throttle({ default: { limit: 40, ttl: 60_000 } })
  @HttpCode(200)
  @Post('devis')
  async devis(@Body() b: DevisDto) {
    let code: Promotion | null = null;
    let refus: string | null = null;
    let lignes;
    try {
      code = await this.tarification.code(b.code);
      lignes = await this.chiffrer(b.lignes, code);
    } catch (e) {
      if (!b.code) throw e;
      refus = (e as Error).message;
      code = null;
      lignes = await this.chiffrer(b.lignes, null);
    }
    if (code && !lignes.some((l) => l.tarif?.promo?.id === code!.id)) {
      refus = 'Ce code ne s’applique à aucun article de votre panier, ou une promotion plus avantageuse est déjà appliquée';
      code = null;
    }
    return {
      code: code?.code ?? null, refus,
      lignes: lignes.map((l) => ({
        produit: l.demande.produit, variante: l.demande.variante, qte: l.demande.qte, disponible: Math.min(l.v?.stock ?? 0, 20),
        prix: l.tarif?.prix ?? 0, avant: l.tarif && l.tarif.avant > l.tarif.prix ? l.tarif.avant : null, promo: l.tarif?.promo?.name ?? null,
      })),
      total: lignes.reduce((s, l) => s + (l.tarif?.prix ?? 0) * l.demande.qte, 0),
      // État des cuisines du panier : horaires, frais de livraison, minimum, jours de service des plats.
      cuisines: [...new Map(lignes.filter((l) => l.p).map((l) => [l.p!.shopId, cuisinePublique(l.p!.shop)])).values()],
      jours: Object.fromEntries(lignes.filter((l) => l.p).map((l) => [l.demande.produit, joursDe(l.p!.days)])),
    };
  }

  // ───────────── Comptes clients
  private jetonClient(c: { id: string; tokenVersion: number }) {
    const charge: Client = { t: 'client', sub: c.id, v: c.tokenVersion };
    return this.jwt.signAsync(charge, { expiresIn: '90d' });
  }
  private profil(c: { id: string; name: string; phone: string; address: string | null; city: string | null }) {
    return { id: c.id, nom: c.name, telephone: c.phone, adresse: c.address, ville: c.city };
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ContreRobots('inscription')
  @Post('clients/inscription')
  async inscription(@Body() b: InscriptionClientDto) {
    const tel = telephone(b.telephone);
    verifierMotDePasse(b.motDePasse);
    if (await this.db.customer.findUnique({ where: { phone: tel } })) throw new BadRequestException('Ce numéro a déjà un compte : connectez-vous.');
    const c = await this.db.customer.create({ data: { name: b.nom.trim(), phone: tel, passwordHash: await hacher(b.motDePasse, 12), address: b.adresse?.trim(), city: b.ville?.trim() } });
    return { jeton: await this.jetonClient(c), client: this.profil(c) };
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @ContreRobots('connexion')
  @Post('clients/connexion')
  async connexion(@Body() b: ConnexionClientDto) {
    const c = await this.db.customer.findUnique({ where: { phone: telephone(b.telephone) } });
    if (!c) {
      await leurrer(b.motDePasse);
      throw new UnauthorizedException('Téléphone ou mot de passe incorrect');
    }
    if (!c.active) throw new UnauthorizedException('Ce compte est suspendu. Contactez GalsenEAT.');
    const { bon, essais } = await essayer(this.db.customer, c, b.motDePasse, c.passwordHash);
    if (!bon) throw new UnauthorizedException(essais >= ESSAIS_MAX ? 'Trop d’essais : compte bloqué 15 minutes' : 'Téléphone ou mot de passe incorrect');
    return { jeton: await this.jetonClient(c), client: this.profil(c) };
  }

  /** Arriver sur le Market déjà connecté, après une inscription sur galseneat-sn.com. */
  @PourClient()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('clients/passage')
  passage(@MoiClient() k: Client) {
    return this.passages.creer('client', k.sub);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @ContreRobots('connexion')
  @Post('clients/passage/ouvrir')
  async ouvrir(@Body() b: PassageClientDto) {
    const c = await this.db.customer.findFirst({ where: { id: await this.passages.ouvrir('client', b.code), active: true } });
    if (!c) throw new UnauthorizedException('Ce compte n’est plus actif');
    return { jeton: await this.jetonClient(c), client: this.profil(c) };
  }

  @PourClient()
  @Get('clients/moi')
  async moi(@MoiClient() k: Client) {
    return this.profil(await this.db.customer.findUniqueOrThrow({ where: { id: k.sub } }));
  }

  @PourClient()
  @Patch('clients/moi')
  async majMoi(@MoiClient() k: Client, @Body() b: ProfilClientDto) {
    return this.profil(await this.db.customer.update({ where: { id: k.sub }, data: { name: b.nom?.trim(), address: b.adresse?.trim(), city: b.ville?.trim() } }));
  }

  /** Changer de mot de passe déconnecte les autres appareils. */
  @PourClient()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @Post('clients/mot-de-passe')
  async motDePasse(@MoiClient() k: Client, @Body() b: NouveauMotDePasseDto) {
    const c = await this.db.customer.findUniqueOrThrow({ where: { id: k.sub } });
    if (!(await comparer(b.actuel, c.passwordHash))) throw new BadRequestException('Mot de passe actuel incorrect');
    verifierMotDePasse(b.nouveau);
    return { jeton: await this.jetonClient(await this.db.customer.update({ where: { id: c.id }, data: { passwordHash: await hacher(b.nouveau, 12), tokenVersion: { increment: 1 } } })) };
  }

  /** Suppression définitive du compte, avec le mot de passe. */
  @PourClient()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @Post('clients/supprimer')
  supprimer(@MoiClient() k: Client, @Body() b: SuppressionDto) {
    return this.suppression.client(k.sub, b.motDePasse);
  }

  // ───────────── Commandes clients
  /** Le panier peut mélanger plusieurs boutiques : une commande est créée par boutique. */
  @PourClient()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('commandes')
  async commander(@MoiClient() k: Client, @Body() b: CommandeDto, @Ip() ip: string) {
    const client = await this.db.customer.findUniqueOrThrow({ where: { id: k.sub } });
    const souhait = b.heure ? new Date(b.heure) : null;
    if (souhait && (Number.isNaN(souhait.getTime()) || souhait.getTime() > Date.now() + 7 * 86400000)) throw new BadRequestException('Heure souhaitée invalide : choisissez dans les 7 prochains jours');
    const quand = souhait ?? new Date();
    const remiseDe = (shopId: string) => b.remises?.find((r) => r.boutique === shopId)?.remise ?? b.remise;
    const code = await this.tarification.code(b.code, client.id);
    const chiffrees = await this.chiffrer(b.lignes, code);
    const parBoutique = new Map<string, { shop: NonNullable<(typeof chiffrees)[number]['p']>['shop']; lignes: { p: NonNullable<(typeof chiffrees)[number]['p']>; v: Declinaison; tarif: NonNullable<(typeof chiffrees)[number]['tarif']>; qte: number }[] }>();
    for (const { demande: l, p, v, tarif } of chiffrees) {
      if (!p) throw new BadRequestException('Un article n’est plus disponible');
      if (p.kind !== 'article') throw new BadRequestException(`« ${p.name} » se réserve : choisissez une date sur sa fiche`);
      if (!v || !tarif) throw new BadRequestException(`« ${p.name} » : taille ou couleur indisponible`);
      const demandees = b.lignes.filter((x) => x.variante === l.variante).reduce((s, x) => s + x.qte, 0);
      if (v.stock < demandees) throw new BadRequestException(`« ${p.name} » : plus que ${v.stock} disponible${v.stock > 1 ? 's' : ''}`);
      const remise = remiseDe(p.shopId);
      if (remise === 'livraison' && !p.shop.delivery) throw new BadRequestException(`${p.shop.name} ne livre pas : choisissez le retrait`);
      if (remise === 'retrait' && !p.shop.pickup) throw new BadRequestException(`${p.shop.name} ne fait que la livraison`);
      if (remise === 'livraison' && !(b.adresse ?? client.address)?.trim()) throw new BadRequestException('Adresse de livraison requise');
      if (!auMenu(p.days, quand)) throw new BadRequestException(`« ${p.name} » n’est pas au menu ce jour-là (servi le ${joursDe(p.days).map(nomJour).join(', ')})`);
      const g = parBoutique.get(p.shopId) ?? { shop: p.shop, lignes: [] };
      g.lignes.push({ p, v, tarif, qte: l.qte });
      parBoutique.set(p.shopId, g);
    }
    const somme = chiffrees.reduce((s, l) => s + l.tarif!.prix * l.demande.qte, 0);
    if (b.total !== undefined && b.total !== somme) throw new ConflictException('Les prix ont changé depuis l’ouverture de votre panier : vérifiez le nouveau total');
    const codeUtile = code && chiffrees.some((l) => l.tarif?.promo?.id === code.id) ? code : null;
    if (codeUtile) {
      const { count } = await this.db.promotion.updateMany({ where: { id: codeUtile.id, ...(codeUtile.maxUses === null ? {} : { uses: { lt: codeUtile.maxUses } }) }, data: { uses: { increment: 1 } } });
      if (!count) throw new BadRequestException('Ce code vient d’être épuisé');
    }

    // Règles de la cuisine : service ouvert à l'heure voulue, délai de préparation, minimum de commande.
    for (const [, g] of parBoutique) {
      const s = g.shop;
      const tot = g.lignes.reduce((t, l) => t + l.tarif.prix * l.qte, 0);
      if (s.minOrder && tot < s.minOrder) throw new BadRequestException(`${s.name} : commande minimum ${s.minOrder.toLocaleString('fr-FR')} F`);
      if (souhait) {
        if (souhait < plusTot(s)) throw new BadRequestException(`${s.name} a besoin d’environ ${s.prepMinutes} min : choisissez une heure plus tardive`);
        if (!sertA(s, souhait)) throw new BadRequestException(`${s.name} ne sert pas à cette heure-là`);
      } else if (!sertA(s, new Date())) {
        throw new BadRequestException(`${s.name} : ${etat(s).texte.toLowerCase()}. Choisissez une heure de retrait ou de livraison.`);
      }
    }

    const creees: unknown[] = [];
    for (const [shopId, g] of parBoutique) {
      const remise = remiseDe(shopId);
      const adresse = remise === 'livraison' ? (b.adresse ?? client.address ?? '').trim() : null;
      const frais = remise === 'livraison' ? g.shop.deliveryFee : 0;
      creees.push(await this.gestion.creer({ client, shop: g.shop, lignes: g.lignes, remise, adresse, note: b.note, code: codeUtile, codeReserve: true, ip, supplement: frais, libelleSupplement: 'Livraison', heure: souhait }));
    }
    return { commandes: creees };
  }

  @PourClient()
  @Get('commandes')
  async mesCommandes(@MoiClient() k: Client) {
    const l = await this.db.marketOrder.findMany({ where: { customerId: k.sub }, include: { shop: { select: PUBLIC_SHOP }, reviews: MON_AVIS }, orderBy: { createdAt: 'desc' }, take: 100 });
    return l.map((o) => ({ ...o, kind: reservation(o.kind), shop: boutiquePublique(o.shop), items: json(o.items, []) }));
  }

  @PourClient()
  @Get('commandes/:id')
  async maCommande(@MoiClient() k: Client, @Param('id') id: string) {
    const o = await this.db.marketOrder.findFirst({ where: { id, customerId: k.sub }, include: { shop: { select: PUBLIC_SHOP }, reviews: MON_AVIS } });
    if (!o) throw new NotFoundException();
    const etapes = await this.db.syncRecord.findMany({ where: { shopId: o.shopId, table: 'order_events' } });
    return {
      ...o, kind: reservation(o.kind), shop: boutiquePublique(o.shop), items: json(o.items, []), livraison: await this.livraison.pourCommande(id),
      probleme: await this.litiges.pourCommande(id), problemePossible: this.litiges.possible(o),
      etapes: etapes.map((e) => json<Record<string, unknown>>(e.data, {})).filter((e) => e.order_id === id).sort((a, b) => String(a.date).localeCompare(String(b.date))),
    };
  }

  /** Le client peut annuler tant que la boutique n'a pas commencé la préparation. */
  @PourClient()
  @HttpCode(200)
  @Post('commandes/:id/annuler')
  async annuler(@MoiClient() k: Client, @Param('id') id: string) {
    if (!(await this.db.marketOrder.findFirst({ where: { id, customerId: k.sub } }))) throw new NotFoundException();
    await this.gestion.annuler(id, 'Annulée par le client', 'client');
    return { ok: true };
  }

  /** Le client confirme avoir reçu sa commande. */
  @PourClient()
  @HttpCode(200)
  @Post('commandes/:id/recue')
  async confirmer(@MoiClient() k: Client, @Param('id') id: string) {
    if (!(await this.db.marketOrder.findFirst({ where: { id, customerId: k.sub } }))) throw new NotFoundException();
    await this.gestion.confirmer(id, 'Réception confirmée par le client');
    return { ok: true };
  }
}
