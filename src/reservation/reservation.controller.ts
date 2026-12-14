import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Ip, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsIn, IsInt, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from 'class-validator';
import { Acteur, Client, Moi, MoiClient, PourClient, Public, Roles } from '../core/auth.guard';
import { JournalService } from '../core/journal.service';
import { json } from '../core/outils';
import { PrismaService } from '../core/prisma.service';
import { CommandesService } from '../market/commandes.service';
import { EN_VITRINE, VISIBLE } from '../market/vitrine';
import { Declinaison, PrixService } from '../prix/prix.service';
import { nomPublic } from '../social/social.service';
import { ReservationService, heureDe, jourDe } from './reservation.service';

class ReservationDto {
  @IsString() @Length(6, 64) produit!: string;
  @IsString() @Length(6, 64) variante!: string;
  /** « 2026-12-20 10:30 » pour un rendez-vous, « 2026-12-20 » pour le premier jour d'une location. */
  @Matches(/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/) debut!: string;
  /** Dernier jour d'une location. */
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) fin?: string;
  /** Personnes pour une prestation, pièces pour une location. */
  @IsOptional() @IsInt() @Min(1) @Max(20) qte?: number;
  @IsIn(['retrait', 'domicile', 'livraison']) lieu!: 'retrait' | 'domicile' | 'livraison';
  @IsOptional() @IsString() @MaxLength(200) adresse?: string;
  @IsOptional() @IsString() @MaxLength(400) note?: string;
  @IsOptional() @IsString() @MaxLength(30) code?: string;
  /** Total vu par le client : la demande est refusée si le prix a changé entre-temps. */
  @IsOptional() @IsInt() @Min(0) total?: number;
}
class AvisDto {
  @IsString() @Length(6, 64) produit!: string;
  @IsInt() @Min(1) @Max(5) note!: number;
  @IsOptional() @IsString() @MaxLength(600) texte?: string;
}
class ReponseAvisDto {
  @IsString() @Length(1, 500) texte!: string;
}
const propre = (t?: string) => t?.replace(/\s+/g, ' ').trim() || null;

/** Réserver une prestation ou une location, puis donner son avis. */
@Controller('market')
export class ReservationController {
  constructor(
    private readonly db: PrismaService,
    private readonly agenda: ReservationService,
    private readonly tarification: PrixService,
    private readonly commandes: CommandesService,
  ) {}

  private async lire(id: string, variante?: string) {
    const p = await this.db.marketProduct.findFirst({ where: { id, ...EN_VITRINE, shop: VISIBLE }, include: { shop: true } });
    if (!p) throw new NotFoundException('Cette offre n’est plus en ligne');
    if (p.kind === 'article') throw new BadRequestException('Cet article s’achète directement, sans réservation');
    const vs = json<Declinaison[]>(p.variants, []);
    const v = variante ? vs.find((x) => x.id === variante) : vs[0];
    if (!v) throw new NotFoundException('Cette formule n’existe plus');
    return { p, v };
  }

  @Public()
  @Get('produits/:id/disponibilites')
  async disponibilites(@Param('id') id: string, @Query('variante') variante?: string, @Query('qte') qte?: string, @Query('lieu') lieu?: string) {
    const { p, v } = await this.lire(id, variante);
    return this.agenda.disponibilites(p, v, { personnes: Math.min(20, Math.max(1, Number(qte) || 1)), domicile: lieu === 'domicile' });
  }

  @PourClient()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('reservations')
  async reserver(@MoiClient() k: Client, @Body() b: ReservationDto, @Ip() ip: string) {
    const client = await this.db.customer.findUniqueOrThrow({ where: { id: k.sub } });
    const { p, v } = await this.lire(b.produit, b.variante);
    const qte = b.qte ?? 1;
    const location = p.kind === 'location';
    const domicile = b.lieu === 'domicile';
    if (location ? domicile : b.lieu === 'livraison') throw new BadRequestException('Lieu non prévu pour cette offre');
    if (location) {
      if (b.lieu === 'livraison' && !p.shop.delivery) throw new BadRequestException(`${p.shop.name} ne livre pas : choisissez le retrait`);
      if (b.lieu === 'retrait' && !p.shop.pickup) throw new BadRequestException(`${p.shop.name} ne fait que la livraison`);
    } else {
      if (domicile && p.place === 'atelier') throw new BadRequestException('Cette prestation se fait sur place seulement');
      if (!domicile && p.place === 'domicile') throw new BadRequestException('Cette prestation se fait chez vous : indiquez votre adresse');
      if (!/ \d{2}:\d{2}$/.test(b.debut)) throw new BadRequestException('Choisissez une heure');
    }
    const adresse = b.lieu === 'retrait' ? null : (b.adresse ?? client.address)?.trim() || null;
    if (b.lieu !== 'retrait' && !adresse) throw new BadRequestException('Adresse requise');

    const { debut, fin, jours } = this.agenda.periode(p, v, { debut: b.debut, fin: b.fin, personnes: qte, domicile });
    const code = await this.tarification.code(b.code, client.id);
    const t = this.tarification.prix(p, v.price, await this.tarification.actives(), code);
    if (code?.minTotal && v.price * jours * qte < code.minTotal) throw new BadRequestException(`Ce code demande ${code.minTotal.toLocaleString('fr-FR')} F minimum`);
    // Le déplacement est payé une fois, quel que soit le nombre de personnes.
    const deplacement = domicile ? (p.travelFee ?? 0) : 0;
    const total = t.prix * jours * qte + deplacement;
    if (b.total !== undefined && b.total !== total) throw new ConflictException('Le prix a changé : vérifiez le nouveau total');

    const formule = [v.size, v.color].filter(Boolean).join(' · ');
    const tarif = { ...t, prix: t.prix * jours, avant: t.avant * jours, part: t.part * jours };
    const r = await this.commandes.creer({
      client, shop: p.shop, code, ip, remise: b.lieu, adresse, note: b.note,
      lignes: [{ p, v, tarif, qte, libelle: [formule, location ? `${jours} jour${jours > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · ') }],
      supplement: deplacement,
      reservation: {
        kind: location ? 'location' : 'rdv', debut, fin, caution: location ? (p.caution ?? 0) * qte : 0,
        controler: (tx, id) => this.agenda.verifier(tx, p, v, debut, fin, qte, id),
      },
    });
    return { ...r, debut: `${jourDe(debut)}${location ? '' : ` ${heureDe(debut)}`}` };
  }

  // ───────────── Avis : seulement après une commande reçue ou un rendez-vous passé
  private async avis(where: { productId?: string; shopId?: string }) {
    const l = await this.db.review.findMany({
      where: { ...where, hidden: false }, orderBy: { createdAt: 'desc' }, take: 60,
      include: { customer: { select: { name: true } }, product: { select: { id: true, name: true, photoUrl: true } } },
    });
    return l.map((a) => ({ id: a.id, note: a.stars, texte: a.text, date: a.createdAt, nom: nomPublic(a.customer.name), reponse: a.reply, article: { id: a.product.id, nom: a.product.name, photo: a.product.photoUrl } }));
  }

  @Public()
  @Get('produits/:id/avis')
  avisProduit(@Param('id') id: string) {
    return this.avis({ productId: id });
  }

  @Public()
  @Get('boutiques/:slug/avis')
  async avisBoutique(@Param('slug') slug: string) {
    const s = await this.db.shop.findFirst({ where: { slug, ...VISIBLE }, select: { id: true } });
    if (!s) throw new NotFoundException('Boutique introuvable');
    return this.avis({ shopId: s.id });
  }

  @PourClient()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(200)
  @Post('commandes/:id/avis')
  async noter(@MoiClient() k: Client, @Param('id') id: string, @Body() b: AvisDto) {
    const o = await this.db.marketOrder.findFirst({ where: { id, customerId: k.sub } });
    if (!o) throw new NotFoundException();
    if (o.status !== 'livree' && !o.receivedAt) throw new BadRequestException('Vous pourrez donner votre avis une fois la commande reçue');
    if (!json<{ produit: string }[]>(o.items, []).some((x) => x.produit === b.produit)) throw new BadRequestException('Cet article n’est pas dans la commande');
    const existe = await this.db.marketProduct.count({ where: { id: b.produit } });
    if (!existe) throw new NotFoundException('La boutique a retiré cet article');
    const cle = { orderId: id, productId: b.produit };
    const donnees = { stars: b.note, text: propre(b.texte) };
    await this.db.review.upsert({ where: { orderId_productId: cle }, create: { ...cle, shopId: o.shopId, customerId: k.sub, ...donnees }, update: donnees });
    await this.commandes.notes(o.shopId, b.produit);
    return { ok: true };
  }
}

/** Les avis, vus par la boutique. */
@Controller('avis')
@Roles('PROPRIETAIRE', 'GERANT')
export class AvisController {
  constructor(private readonly db: PrismaService, private readonly journal: JournalService) {}

  @Get()
  async liste(@Moi() a: Acteur) {
    const s = await this.db.shop.findUniqueOrThrow({ where: { id: a.shop }, select: { ratingSum: true, ratingCount: true } });
    const l = await this.db.review.findMany({ where: { shopId: a.shop, hidden: false }, orderBy: { createdAt: 'desc' }, take: 200, include: { customer: { select: { name: true } }, product: { select: { name: true } } } });
    return {
      note: s.ratingCount ? Math.round((s.ratingSum / s.ratingCount) * 10) / 10 : null, nombre: s.ratingCount,
      avis: l.map((x) => ({ id: x.id, commande: x.orderId, note: x.stars, texte: x.text, date: x.createdAt, nom: nomPublic(x.customer.name), article: x.product.name, reponse: x.reply })),
    };
  }

  @HttpCode(200)
  @Post(':id/reponse')
  async repondre(@Moi() a: Acteur, @Param('id') id: string, @Body() b: ReponseAvisDto) {
    const r = await this.db.review.findUnique({ where: { id } });
    if (!r) throw new NotFoundException();
    if (r.shopId !== a.shop) throw new ForbiddenException();
    await this.db.review.update({ where: { id }, data: { reply: propre(b.texte) } });
    await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, action: 'avis.reponse', entityId: id, summary: b.texte.slice(0, 80) });
    return { ok: true };
  }
}
