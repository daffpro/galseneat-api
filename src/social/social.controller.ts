import { BadRequestException, Body, Controller, Delete, Get, Headers, HttpCode, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, Length, MaxLength } from 'class-validator';
import { JournalAdminService } from '../admin/journal-admin.service';
import { Acteur, Administrateur, Client, Moi, MoiAdmin, MoiClient, PourAdmin, PourClient, Public, Roles } from '../core/auth.guard';
import { JournalService } from '../core/journal.service';
import { json } from '../core/outils';
import { PrismaService } from '../core/prisma.service';
import { DUREES_SPONSOR, FacturationService } from '../facturation/facturation.service';
import { CommandesService } from '../market/commandes.service';
import { PUBLIC_SHOP, VISIBLE, boutiquePublique } from '../market/vitrine';
import { LISIBLE, SocialService, nomPublic } from './social.service';

const MOTIFS = ['faux', 'interdit', 'insulte', 'arnaque', 'autre'];
/** Un commentaire signalé par autant de clients différents est masqué en attendant l'administration. */
const SEUIL_MASQUE = 3;

class CommentaireDto {
  @IsString() @Length(1, 500) texte!: string;
}
class ReponseDto extends CommentaireDto {
  @IsString() @Length(6, 64) parent!: string;
}
class PublicationDto {
  @IsOptional() @IsString() @MaxLength(1000) texte?: string;
  /** Adresses rendues par POST /medias. */
  @IsOptional() @IsArray() @ArrayMaxSize(6) @IsString({ each: true }) @MaxLength(300, { each: true }) photos?: string[];
  @IsOptional() @IsString() @Length(6, 64) article?: string;
}
class SignalementDto {
  @IsIn(['publication', 'commentaire', 'avis']) type!: 'publication' | 'commentaire' | 'avis';
  @IsString() @Length(6, 64) id!: string;
  @IsIn(MOTIFS) motif!: string;
}
class DecisionDto {
  @IsIn(['masquer', 'garder']) decision!: 'masquer' | 'garder';
}
const propre = (t: string) => t.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

/** Le fil vu par les clients. */
@Controller('market')
export class SocialController {
  constructor(private readonly db: PrismaService, private readonly social: SocialService) {}

  private async existe(id: string) {
    if (!(await this.db.post.count({ where: { id, AND: LISIBLE } }))) throw new NotFoundException('Publication introuvable ou retirée');
  }

  @Public()
  @Get('fil')
  async fil(@Headers('authorization') h?: string, @Query('avant') avant?: string, @Query('filtre') filtre?: string, @Query('boutique') boutique?: string) {
    const moi = await this.social.lecteur(h);
    if (boutique) return this.social.fil(moi, { shop: { slug: boutique } }, avant, false);
    if (filtre === 'abonnements') return moi ? this.social.fil(moi, { shop: { followers: { some: { customerId: moi } } } }, avant) : { publications: [], suite: null };
    if (filtre === 'aimes') return moi ? this.social.fil(moi, { likes: { some: { customerId: moi } } }, avant, false) : { publications: [], suite: null };
    // La page Découvrir suit le même classement, sans les places achetées.
    return this.social.pourVous(moi, avant, filtre !== 'decouvrir');
  }

  /** Appui sur une publication sponsorisée : la boutique voit combien elle en a reçu. */
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @HttpCode(200)
  @Post('sponsors/:id/clic')
  async clic(@Param('id') id: string) {
    await this.db.sponsorship.updateMany({ where: { id, endsAt: { gt: new Date() } }, data: { clicks: { increment: 1 } } });
    return { ok: true };
  }

  @Public()
  @Get('stories')
  async stories(@Headers('authorization') h?: string) {
    return this.social.stories(await this.social.lecteur(h));
  }

  @Public()
  @Get('publications/:id')
  async une(@Param('id') id: string, @Headers('authorization') h?: string) {
    return this.social.une(id, await this.social.lecteur(h));
  }

  @Public()
  @Get('boutiques/:slug/social')
  async profil(@Param('slug') slug: string, @Headers('authorization') h?: string) {
    const s = await this.social.boutique(slug);
    const moi = await this.social.lecteur(h);
    const [abonnes, publications, suivie] = await Promise.all([
      this.db.follow.count({ where: { shopId: s.id } }),
      this.db.post.count({ where: { AND: [LISIBLE, { shopId: s.id }] } }),
      moi ? this.db.follow.count({ where: { shopId: s.id, customerId: moi } }) : 0,
    ]);
    return { abonnes, publications, suivie: suivie > 0 };
  }

  @PourClient()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @HttpCode(200)
  @Post('boutiques/:slug/suivre')
  async suivre(@MoiClient() k: Client, @Param('slug') slug: string) {
    const s = await this.social.boutique(slug);
    const cle = { shopId: s.id, customerId: k.sub };
    await this.db.follow.upsert({ where: { shopId_customerId: cle }, create: cle, update: {} });
    return { suivie: true, abonnes: await this.db.follow.count({ where: { shopId: s.id } }) };
  }

  @PourClient()
  @Delete('boutiques/:slug/suivre')
  async nePlusSuivre(@MoiClient() k: Client, @Param('slug') slug: string) {
    const s = await this.social.boutique(slug);
    await this.db.follow.deleteMany({ where: { shopId: s.id, customerId: k.sub } });
    return { suivie: false, abonnes: await this.db.follow.count({ where: { shopId: s.id } }) };
  }

  @PourClient()
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @HttpCode(200)
  @Post('publications/:id/aimer')
  async aimer(@MoiClient() k: Client, @Param('id') id: string) {
    await this.existe(id);
    const cle = { postId: id, customerId: k.sub };
    await this.db.postLike.upsert({ where: { postId_customerId: cle }, create: cle, update: {} });
    return { aime: true, aimes: await this.db.postLike.count({ where: { postId: id } }) };
  }

  @PourClient()
  @Delete('publications/:id/aimer')
  async nePlusAimer(@MoiClient() k: Client, @Param('id') id: string) {
    await this.db.postLike.deleteMany({ where: { postId: id, customerId: k.sub } });
    return { aime: false, aimes: await this.db.postLike.count({ where: { postId: id } }) };
  }

  @Public()
  @Get('publications/:id/commentaires')
  async commentaires(@Param('id') id: string, @Headers('authorization') h?: string) {
    await this.existe(id);
    return this.social.commentaires(id, await this.social.lecteur(h));
  }

  @PourClient()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('publications/:id/commentaires')
  async commenter(@MoiClient() k: Client, @Param('id') id: string, @Body() b: CommentaireDto) {
    const text = propre(b.texte);
    if (!text) throw new BadRequestException('Écrivez un commentaire');
    await this.existe(id);
    const c = await this.db.postComment.create({ data: { postId: id, customerId: k.sub, text }, include: { customer: { select: { name: true } } } });
    return { id: c.id, texte: c.text, date: c.createdAt, deBoutique: false, nom: nomPublic(c.customer!.name), logo: null, moi: true, reponses: [] };
  }

  @PourClient()
  @Delete('commentaires/:id')
  async effacer(@MoiClient() k: Client, @Param('id') id: string) {
    const { count } = await this.db.postComment.deleteMany({ where: { id, customerId: k.sub } });
    if (!count) throw new NotFoundException();
    await this.db.postComment.deleteMany({ where: { parentId: id } });
    return { ok: true };
  }

  @PourClient()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post('signaler')
  async signaler(@MoiClient() k: Client, @Body() b: SignalementDto) {
    const existe = b.type === 'publication' ? await this.db.post.count({ where: { id: b.id } }) : b.type === 'avis' ? await this.db.review.count({ where: { id: b.id } }) : await this.db.postComment.count({ where: { id: b.id } });
    if (!existe) throw new NotFoundException();
    const cle = { customerId: k.sub, kind: b.type, targetId: b.id };
    await this.db.report.upsert({ where: { customerId_kind_targetId: cle }, create: { ...cle, reason: b.motif }, update: {} });
    if (b.type === 'commentaire' && (await this.db.report.count({ where: { kind: 'commentaire', targetId: b.id, handledAt: null } })) >= SEUIL_MASQUE) {
      await this.db.postComment.update({ where: { id: b.id }, data: { hidden: true } });
    }
    return { ok: true };
  }

  @PourClient()
  @Get('activite')
  activite(@MoiClient() k: Client) {
    return this.social.activite(k.sub);
  }

  /** Boutiques suivies et compteurs du profil client. */
  @PourClient()
  @Get('social/moi')
  async moi(@MoiClient() k: Client) {
    const [l, aimes] = await Promise.all([
      this.db.follow.findMany({ where: { customerId: k.sub, shop: VISIBLE }, include: { shop: { select: PUBLIC_SHOP } }, orderBy: { createdAt: 'desc' }, take: 500 }),
      this.db.postLike.count({ where: { customerId: k.sub, post: LISIBLE } }),
    ]);
    return { suivies: l.map((x) => ({ ...boutiquePublique(x.shop), suivie: true })), aimes };
  }
}

/** Les publications vues par la boutique (GalsenEAT Pro). */
@Controller('publications')
@Roles('PROPRIETAIRE', 'GERANT')
export class PublicationsController {
  constructor(private readonly db: PrismaService, private readonly social: SocialService, private readonly journal: JournalService, private readonly facturation: FacturationService) {}

  @Get()
  async liste(@Moi() a: Acteur, @Query('avant') avant?: string) {
    const { sponsorJour } = await this.facturation.tarifs();
    const [s, abonnes, publications] = await Promise.all([
      this.db.shop.findUniqueOrThrow({ where: { id: a.shop }, select: { marketEnabled: true, marketSuspended: true } }),
      this.db.follow.count({ where: { shopId: a.shop } }),
      this.social.deLaBoutique(a.shop, avant),
    ]);
    return { vitrine: s.marketEnabled && !s.marketSuspended, abonnes, sponsor: { prixJour: sponsorJour, durees: DUREES_SPONSOR }, publications };
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post()
  async creer(@Moi() a: Acteur, @Body() b: PublicationDto) {
    const s = await this.db.shop.findUniqueOrThrow({ where: { id: a.shop }, select: { marketEnabled: true } });
    if (!s.marketEnabled) throw new BadRequestException('Ouvrez d’abord votre vitrine sur GalsenEAT Market');
    const text = propre(b.texte ?? '') || null;
    // Seules les photos envoyées par cette boutique sont acceptées, jamais une adresse extérieure.
    const ids = [...new Set((b.photos ?? []).map((u) => /\/api\/medias\/([0-9a-f-]{36})$/.exec(u)?.[1] ?? ''))];
    if ((await this.db.media.count({ where: { shopId: a.shop, id: { in: ids } } })) !== ids.length) throw new BadRequestException('Une photo n’a pas été envoyée correctement');
    const article = b.article ? await this.db.marketProduct.findFirst({ where: { id: b.article, shopId: a.shop, published: true } }) : null;
    if (b.article && !article) throw new BadRequestException('Cet article n’est pas encore dans votre vitrine en ligne');
    if (!ids.length && !article?.photoUrl) throw new BadRequestException('Ajoutez une photo, ou choisissez un article qui en a une');
    const base = (process.env.PUBLIC_URL ?? '').replace(/\/$/, '');
    const photos = ids.length ? ids.map((id) => `${base}/api/medias/${id}`) : [article!.photoUrl!];
    const p = await this.db.post.create({ data: { shopId: a.shop, productId: article?.id, text, photos: JSON.stringify(photos) } });
    await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, deviceId: a.dev, action: 'publication.creee', entity: 'post', entityId: p.id, summary: text ?? article?.name });
    return { id: p.id };
  }

  /** La boutique masque un commentaire sous ses publications, ou efface une de ses réponses. */
  @Delete('commentaires/:id')
  async masquer(@Moi() a: Acteur, @Param('id') id: string) {
    const c = await this.db.postComment.findFirst({ where: { id, post: { shopId: a.shop } } });
    if (!c) throw new NotFoundException();
    if (c.customerId) await this.db.postComment.update({ where: { id }, data: { hidden: true } });
    else await this.db.postComment.delete({ where: { id } });
    return { ok: true };
  }

  @Delete(':id')
  async retirer(@Moi() a: Acteur, @Param('id') id: string) {
    const p = await this.social.postDe(a.shop, id);
    if (await this.db.payment.count({ where: { postId: id, kind: 'sponsor', status: 'attente' } })) throw new BadRequestException('Un paiement est en cours de vérification pour cette publication');
    // Une publication automatique supprimée reviendrait à la prochaine synchronisation : elle est seulement masquée.
    if (p.auto || p.moderated) await this.db.post.update({ where: { id }, data: { hidden: true } });
    else await this.db.post.delete({ where: { id } });
    await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, deviceId: a.dev, action: 'publication.retiree', entity: 'post', entityId: id, summary: p.text ?? undefined });
    return { ok: true };
  }

  @Get(':id/commentaires')
  async commentaires(@Moi() a: Acteur, @Param('id') id: string) {
    await this.social.postDe(a.shop, id);
    return this.social.commentaires(id, null, true);
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post(':id/commentaires')
  async repondre(@Moi() a: Acteur, @Param('id') id: string, @Body() b: ReponseDto) {
    await this.social.postDe(a.shop, id);
    const text = propre(b.texte);
    if (!text) throw new BadRequestException('Écrivez une réponse');
    if (!(await this.db.postComment.count({ where: { id: b.parent, postId: id, parentId: null } }))) throw new NotFoundException('Commentaire introuvable');
    const c = await this.db.postComment.create({ data: { postId: id, employeeId: a.sub, parentId: b.parent, text } });
    return { id: c.id };
  }
}

/** Contenus signalés par les clients. */
@Controller('admin/signalements')
@PourAdmin()
export class SignalementsController {
  constructor(private readonly db: PrismaService, private readonly trace: JournalAdminService, private readonly commandes: CommandesService) {}

  @Get()
  async liste() {
    const l = await this.db.report.findMany({ where: { handledAt: null }, orderBy: { createdAt: 'desc' }, take: 500 });
    const ids = (kind: string) => [...new Set(l.filter((r) => r.kind === kind).map((r) => r.targetId))];
    const [avis, posts, coms] = await Promise.all([
      this.db.review.findMany({ where: { id: { in: ids('avis') } }, include: { customer: { select: { name: true, phone: true } }, shop: { select: { name: true } } } }),
      this.db.post.findMany({ where: { id: { in: ids('publication') } }, include: { shop: { select: { name: true } }, product: { select: { name: true, photoUrl: true } } } }),
      this.db.postComment.findMany({ where: { id: { in: ids('commentaire') } }, include: { customer: { select: { name: true, phone: true } }, post: { select: { shop: { select: { name: true } } } } } }),
    ]);
    return [
      ...posts.map((p) => ({ type: 'publication', id: p.id, boutique: p.shop.name, auteur: p.shop.name, telephone: null as string | null, texte: p.text ?? p.product?.name ?? '', photo: json<string[]>(p.photos, [])[0] ?? p.product?.photoUrl ?? null, masque: p.moderated })),
      ...coms.map((c) => ({ type: 'commentaire', id: c.id, boutique: c.post.shop.name, auteur: c.customer?.name ?? c.post.shop.name, telephone: c.customer?.phone ?? null, texte: c.text, photo: null, masque: c.hidden })),
      ...avis.map((a) => ({ type: 'avis', id: a.id, boutique: a.shop.name, auteur: a.customer.name, telephone: a.customer.phone, texte: `${a.stars}/5 ${a.text ?? ''}`.trim(), photo: null, masque: a.hidden })),
    ].map((x) => {
      const m = l.filter((r) => r.kind === x.type && r.targetId === x.id);
      return { ...x, nombre: m.length, motifs: [...new Set(m.map((r) => r.reason))], date: m[0].createdAt };
    }).sort((a, b) => b.nombre - a.nombre || b.date.getTime() - a.date.getTime());
  }

  /** Places achetées dans le fil, en cours et passées. */
  @Get('sponsors')
  async sponsors() {
    const l = await this.db.sponsorship.findMany({ orderBy: { endsAt: 'desc' }, take: 100, include: { shop: { select: { name: true } }, post: { select: { text: true, product: { select: { name: true } } } } } });
    return l.map((s) => ({ id: s.id, boutique: s.shop.name, texte: s.post.text ?? s.post.product?.name ?? '', debut: s.startsAt, fin: s.endsAt, vues: s.views, clics: s.clicks, actif: s.endsAt > new Date() }));
  }

  @HttpCode(200)
  @Post(':type/:id')
  async decider(@MoiAdmin() m: Administrateur, @Param('type') type: string, @Param('id') id: string, @Body() b: DecisionDto) {
    const cache = b.decision === 'masquer';
    const post = type === 'publication';
    if (type === 'avis') {
      const a = await this.db.review.findUnique({ where: { id } });
      if (!a) throw new NotFoundException('Cet avis n’existe plus');
      await this.db.review.update({ where: { id }, data: { hidden: cache } });
      await this.commandes.notes(a.shopId, a.productId);
      await this.db.report.updateMany({ where: { kind: 'avis', targetId: id, handledAt: null }, data: { handledAt: new Date() } });
      await this.trace.ecrire(m, 'signalement', `Avis signalé : ${cache ? 'retiré' : 'gardé'}`);
      return { ok: true };
    }
    const { count } = post ? await this.db.post.updateMany({ where: { id }, data: { moderated: cache } }) : await this.db.postComment.updateMany({ where: { id }, data: { hidden: cache } });
    await this.db.report.updateMany({ where: { kind: type, targetId: id, handledAt: null }, data: { handledAt: new Date() } });
    if (!count) throw new NotFoundException('Ce contenu n’existe plus');
    await this.trace.ecrire(m, 'signalement', `${post ? 'Publication signalée' : 'Commentaire signalé'} : ${cache ? `${post ? 'retirée' : 'retiré'} du fil` : post ? 'gardée' : 'gardé'}`);
    return { ok: true };
  }
}
