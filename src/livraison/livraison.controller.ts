import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsInt, IsOptional, IsString, Length, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { Acteur, Moi, Public } from '../core/auth.guard';
import { JournalService } from '../core/journal.service';
import { codeAleatoire, telephone } from '../core/outils';
import { PrismaService } from '../core/prisma.service';
import { peut } from '../core/regles';
import { EN_COURS, LivraisonService } from './livraison.service';

class InviterDto {
  @IsString() @Length(2, 80) nom!: string;
  @IsString() @MaxLength(20) telephone!: string;
}
class ArticleDto {
  @IsString() @MaxLength(160) label!: string;
  @IsInt() @Min(1) @Max(999) qte!: number;
}
class ConfierDto {
  @IsString() @Length(6, 64) commande!: string;
  @IsString() @Length(6, 64) livreur!: string;
  @IsString() @Length(1, 40) numero!: string;
  @IsString() @Length(1, 80) client!: string;
  @IsString() @MaxLength(20) telephone!: string;
  @IsString() @Length(3, 200) adresse!: string;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
  @IsInt() @Min(0) @Max(50_000_000) aEncaisser!: number;
  @IsOptional() @IsInt() @Min(0) @Max(200_000) frais?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(60) @ValidateNested({ each: true }) @Type(() => ArticleDto) articles?: ArticleDto[];
}

/** « Mes livraisons » : les livreurs de la boutique et leurs missions. */
@Controller('livraisons')
export class LivraisonController {
  constructor(private readonly db: PrismaService, private readonly service: LivraisonService, private readonly journal: JournalService) {}

  private async droit(a: Acteur) {
    if (!peut(a, 'livraisons')) throw new ForbiddenException('Le propriétaire ne vous a pas donné accès aux livraisons');
    await this.service.exigerAbonnement(a.shop);
  }

  @Get()
  async missions(@Moi() a: Acteur, @Query('commande') commande?: string) {
    await this.droit(a);
    const ou = { shopId: a.shop, orderId: commande || undefined };
    const enCours = await this.db.delivery.findMany({ where: { ...ou, status: { in: EN_COURS } }, include: { courier: true }, orderBy: { createdAt: 'desc' } });
    const finies = await this.db.delivery.findMany({ where: { ...ou, status: { notIn: EN_COURS } }, include: { courier: true }, orderBy: { createdAt: 'desc' }, take: 60 });
    return { enCours: enCours.map((d) => this.service.pourBoutique(d)), finies: finies.map((d) => this.service.pourBoutique(d)) };
  }

  @Post()
  async confier(@Moi() a: Acteur, @Body() b: ConfierDto) {
    await this.droit(a);
    const d = await this.service.confier(a.shop, { ...b, telephone: telephone(b.telephone) });
    await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, deviceId: a.dev, action: 'livraison.confiee', entity: 'orders', entityId: d.orderId, summary: `${d.number} → ${d.courier?.name}` });
    return this.service.pourBoutique(d);
  }

  @HttpCode(200)
  @Post(':id/annuler')
  async annuler(@Moi() a: Acteur, @Param('id') id: string) {
    await this.droit(a);
    await this.service.trouver(id, { shopId: a.shop });
    const d = await this.service.passer(id, EN_COURS, { status: 'annulee', endedAt: new Date() });
    await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, deviceId: a.dev, action: 'livraison.annulee', entity: 'orders', entityId: d.orderId, summary: d.number });
    return this.service.pourBoutique(d);
  }

  // ───────────── Livreurs
  @Get('livreurs')
  async livreurs(@Moi() a: Acteur) {
    await this.droit(a);
    const liens = await this.db.courierLink.findMany({ where: { shopId: a.shop, status: { in: ['invite', 'demande', 'actif'] } }, include: { courier: true }, orderBy: { createdAt: 'desc' } });
    const charge = await this.db.delivery.groupBy({ by: ['courierId'], where: { shopId: a.shop, status: { in: EN_COURS } }, _count: true });
    const faites = await this.db.delivery.groupBy({ by: ['courierId'], where: { shopId: a.shop, status: 'livree' }, _count: true });
    const n = (l: { courierId: string | null; _count: number }[], id: string | null) => l.find((x) => x.courierId === id)?._count ?? 0;
    return liens.map((l) => ({
      id: l.id, statut: l.status, nom: l.courier?.name ?? l.name, telephone: l.phone, code: l.status === 'invite' ? l.code : null, inscrit: !!l.courierId,
      livreur: l.courierId, vehicule: l.courier?.vehicle ?? null, ville: l.courier?.city ?? null, enService: l.status === 'actif' && !!l.courier?.available,
      enCours: l.courierId ? n(charge, l.courierId) : 0, livrees: l.courierId ? n(faites, l.courierId) : 0,
    }));
  }

  /** La boutique inscrit son livreur : il rejoint avec le code reçu (son numéro seul ne suffit pas). */
  @Post('livreurs')
  async inviter(@Moi() a: Acteur, @Body() b: InviterDto) {
    await this.droit(a);
    const phone = telephone(b.telephone);
    const deja = await this.db.courierLink.findUnique({ where: { shopId_phone: { shopId: a.shop, phone } } });
    if (deja?.status === 'actif') throw new BadRequestException('Ce livreur travaille déjà avec vous');
    if (deja?.status === 'demande') throw new BadRequestException('Ce livreur vous a déjà envoyé une demande : acceptez-la');
    const data = { name: b.nom.trim(), status: 'invite', code: codeAleatoire(6) };
    const l = await this.db.courierLink.upsert({ where: { shopId_phone: { shopId: a.shop, phone } }, create: { shopId: a.shop, phone, ...data }, update: data });
    await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, deviceId: a.dev, action: 'livreur.invite', summary: l.name });
    return { id: l.id, code: l.code };
  }

  /** Livreurs inscrits seuls, qui cherchent une boutique dans la ville. Leur numéro n'est donné qu'après accord. */
  @Get('livreurs/disponibles')
  async disponibles(@Moi() a: Acteur) {
    await this.droit(a);
    const s = await this.db.shop.findUniqueOrThrow({ where: { id: a.shop }, select: { city: true } });
    const pris = await this.db.courierLink.findMany({ where: { shopId: a.shop, status: { in: ['invite', 'demande', 'actif'] }, courierId: { not: null } }, select: { courierId: true } });
    const l = await this.db.courier.findMany({ where: { active: true, searching: true, id: { notIn: pris.map((p) => p.courierId!) } }, include: { _count: { select: { deliveries: { where: { status: 'livree' } } } } }, orderBy: { createdAt: 'desc' }, take: 200 });
    const ville = (x?: string | null) => (x ?? '').trim().toLowerCase();
    return l
      .sort((x, y) => Number(ville(y.city) === ville(s.city)) - Number(ville(x.city) === ville(s.city)))
      .slice(0, 60)
      .map((c) => ({ id: c.id, nom: c.name, ville: c.city, vehicule: c.vehicle, livrees: c._count.deliveries }));
  }

  @HttpCode(200)
  @Post('livreurs/disponibles/:id/proposer')
  async proposer(@Moi() a: Acteur, @Param('id') id: string) {
    await this.droit(a);
    const c = await this.db.courier.findFirst({ where: { id, active: true, searching: true } });
    if (!c) throw new NotFoundException('Ce livreur n’est plus disponible');
    const deja = await this.db.courierLink.findUnique({ where: { shopId_phone: { shopId: a.shop, phone: c.phone } } });
    if (deja?.status === 'actif' || deja?.status === 'demande') throw new BadRequestException('Ce livreur est déjà dans votre liste');
    const data = { courierId: c.id, name: c.name, status: 'invite', code: null };
    await this.db.courierLink.upsert({ where: { shopId_phone: { shopId: a.shop, phone: c.phone } }, create: { shopId: a.shop, phone: c.phone, ...data }, update: data });
    return { ok: true };
  }

  @HttpCode(200)
  @Post('livreurs/:id/accepter')
  async accepter(@Moi() a: Acteur, @Param('id') id: string) {
    await this.droit(a);
    const { count } = await this.db.courierLink.updateMany({ where: { id, shopId: a.shop, status: 'demande' }, data: { status: 'actif' } });
    if (!count) throw new NotFoundException('Demande introuvable');
    const l = await this.db.courierLink.findUniqueOrThrow({ where: { id } });
    await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, deviceId: a.dev, action: 'livreur.accepte', summary: l.name });
    return { ok: true };
  }

  /** Refuse une demande, annule une invitation ou arrête de travailler avec un livreur. */
  @HttpCode(200)
  @Post('livreurs/:id/retirer')
  async retirer(@Moi() a: Acteur, @Param('id') id: string) {
    await this.droit(a);
    const l = await this.db.courierLink.findFirst({ where: { id, shopId: a.shop } });
    if (!l) throw new NotFoundException();
    if (l.courierId && (await this.db.delivery.count({ where: { shopId: a.shop, courierId: l.courierId, status: { in: EN_COURS } } }))) throw new BadRequestException('Ce livreur a une mission en cours : terminez-la ou annulez-la d’abord');
    await this.db.courierLink.update({ where: { id }, data: { status: 'retire', code: null } });
    await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, deviceId: a.dev, action: 'livreur.retire', summary: l.name });
    return { ok: true };
  }
}

/** Lien de suivi envoyé au client qui n'a pas de compte Market. Le jeton (128 bits) vaut autorisation. */
@Controller('suivi')
export class SuiviController {
  constructor(private readonly db: PrismaService, private readonly service: LivraisonService) {}

  @Public()
  @Get(':jeton')
  async suivre(@Param('jeton') jeton: string) {
    const d = /^[a-f0-9]{32}$/.test(jeton) ? await this.db.delivery.findUnique({ where: { token: jeton }, include: { courier: true, shop: { select: { name: true, phone: true, logoUrl: true } } } }) : null;
    // Le lien meurt 2 jours après la fin de la livraison.
    if (!d || (d.endedAt && Date.now() - d.endedAt.getTime() > 2 * 86_400_000)) throw new NotFoundException('Ce lien de suivi n’est plus valable');
    return {
      numero: d.number, boutique: { nom: d.shop.name, telephone: d.shop.phone, logo: d.shop.logoUrl },
      ...this.service.pourClient(d),
      // La boutique connaît ce lien. Pour une commande Market, le code ne se lit que dans le compte du client : il prouve la remise.
      ...(d.marketOrderId ? { code: null, codeMarket: ['acceptee', 'enroute'].includes(d.status) } : {}),
    };
  }
}
