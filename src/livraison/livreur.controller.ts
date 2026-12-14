import { BadRequestException, Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, Patch, Post, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Throttle } from '@nestjs/throttler';
import { Courier } from '@prisma/client';
import { comparer, hacher } from '../core/empreintes';
import { IsBoolean, IsIn, IsNumber, IsOptional, IsString, Length, Max, MaxLength, Min } from 'class-validator';
import { Livreur, MoiLivreur, PourLivreur, Public } from '../core/auth.guard';
import { ContreRobots } from '../core/robots';
import { ESSAIS_MAX, json, telephone, verifierMotDePasse } from '../core/outils';
import { essayer, leurrer } from '../core/essais';
import { PrismaService } from '../core/prisma.service';
import { EN_COURS, LivraisonService, Mission, VEHICULES } from './livraison.service';

class InscriptionLivreurDto {
  @IsString() @Length(2, 80) nom!: string;
  @IsString() @MaxLength(20) telephone!: string;
  @IsString() @Length(8, 100) motDePasse!: string;
  @IsOptional() @IsString() @MaxLength(60) ville?: string;
  @IsIn(VEHICULES) vehicule!: string;
}
class ConnexionLivreurDto {
  @IsString() @MaxLength(20) telephone!: string;
  @IsString() @MaxLength(100) motDePasse!: string;
}
class NouveauMotDePasseDto {
  @IsString() @MaxLength(100) actuel!: string;
  @IsString() @Length(8, 100) nouveau!: string;
}
class ProfilLivreurDto {
  @IsOptional() @IsString() @Length(2, 80) nom?: string;
  @IsOptional() @IsString() @MaxLength(60) ville?: string;
  @IsOptional() @IsIn(VEHICULES) vehicule?: string;
  @IsOptional() @IsBoolean() enService?: boolean;
  @IsOptional() @IsBoolean() cherche?: boolean;
}
class CodeDto {
  @IsString() @Length(4, 20) code!: string;
}
class PositionDto {
  @IsNumber() @Min(-90) @Max(90) lat!: number;
  @IsNumber() @Min(-180) @Max(180) lng!: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100_000) precision?: number;
}
class RemiseDto {
  @IsOptional() @IsString() @Length(4, 4) code?: string;
}
class MotifDto {
  @IsString() @Length(3, 200) motif!: string;
}

/** Appli GalsenEAT Livreur. */
@Controller('livreurs')
export class LivreurController {
  constructor(private readonly db: PrismaService, private readonly jwt: JwtService, private readonly service: LivraisonService) {}

  private jeton(c: Courier) {
    return this.jwt.signAsync({ t: 'livreur', sub: c.id, v: c.tokenVersion } satisfies Livreur, { expiresIn: '30d' });
  }
  private profil(c: Courier) {
    return { id: c.id, nom: c.name, telephone: c.phone, ville: c.city, vehicule: c.vehicle, enService: c.available, cherche: c.searching };
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ContreRobots('inscription')
  @Post('inscription')
  async inscription(@Body() b: InscriptionLivreurDto) {
    const phone = telephone(b.telephone);
    verifierMotDePasse(b.motDePasse);
    if (await this.db.courier.findUnique({ where: { phone } })) throw new BadRequestException('Ce numéro a déjà un compte : connectez-vous.');
    const c = await this.db.courier.create({ data: { name: b.nom.trim(), phone, passwordHash: await hacher(b.motDePasse, 12), city: b.ville?.trim() || null, vehicle: b.vehicule } });
    return { jeton: await this.jeton(c), livreur: this.profil(c) };
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @ContreRobots('connexion')
  @Post('connexion')
  async connexion(@Body() b: ConnexionLivreurDto) {
    const c = await this.db.courier.findUnique({ where: { phone: telephone(b.telephone) } });
    if (!c) {
      await leurrer(b.motDePasse);
      throw new UnauthorizedException('Téléphone ou mot de passe incorrect');
    }
    const { bon, essais } = await essayer(this.db.courier, c, b.motDePasse, c.passwordHash);
    if (!bon) throw new UnauthorizedException(essais >= ESSAIS_MAX ? 'Trop d’essais : compte bloqué 15 minutes' : 'Téléphone ou mot de passe incorrect');
    if (!c.active) throw new UnauthorizedException('Compte suspendu : contactez GalsenEAT');
    return { jeton: await this.jeton(c), livreur: this.profil(c) };
  }

  @PourLivreur()
  @Patch('moi')
  async modifier(@MoiLivreur() m: Livreur, @Body() b: ProfilLivreurDto) {
    if (b.enService === false && (await this.db.delivery.count({ where: { courierId: m.sub, status: 'enroute' } }))) throw new BadRequestException('Terminez votre livraison en route avant la pause');
    const c = await this.db.courier.update({
      where: { id: m.sub },
      // En pause : la dernière position est effacée, plus personne ne la voit.
      data: { name: b.nom?.trim(), city: b.ville?.trim(), vehicle: b.vehicule, available: b.enService, searching: b.cherche, ...(b.enService === false ? { lat: null, lng: null, accuracy: null, positionAt: null } : {}) },
    });
    return this.profil(c);
  }

  @PourLivreur()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @Post('mot-de-passe')
  async motDePasse(@MoiLivreur() m: Livreur, @Body() b: NouveauMotDePasseDto) {
    const c = await this.db.courier.findUniqueOrThrow({ where: { id: m.sub } });
    if (!(await comparer(b.actuel, c.passwordHash))) throw new BadRequestException('Mot de passe actuel incorrect');
    verifierMotDePasse(b.nouveau);
    return { jeton: await this.jeton(await this.db.courier.update({ where: { id: c.id }, data: { passwordHash: await hacher(b.nouveau, 12), tokenVersion: { increment: 1 } } })) };
  }

  /** Suppression du compte par le livreur : ses missions restent dans l'historique des boutiques, sans ses données. */
  @PourLivreur()
  @Delete('moi')
  async supprimer(@MoiLivreur() m: Livreur) {
    if (await this.db.delivery.count({ where: { courierId: m.sub, status: { in: EN_COURS } } })) throw new BadRequestException('Terminez vos missions en cours avant de supprimer le compte');
    await this.db.$transaction([
      this.db.courierLink.deleteMany({ where: { courierId: m.sub } }),
      this.db.accessRequest.deleteMany({ where: { kind: 'livreur', accountId: m.sub } }),
      this.db.courier.delete({ where: { id: m.sub } }),
    ]);
    return { ok: true };
  }

  // ───────────── Boutiques
  private async liens(id: string) {
    const l = await this.db.courierLink.findMany({ where: { courierId: id, status: { in: ['invite', 'demande', 'actif'] } }, include: { shop: { select: { name: true, phone: true, city: true, logoUrl: true } } }, orderBy: { createdAt: 'desc' } });
    return l.map((x) => ({ id: x.id, statut: x.status, boutique: x.shop.name, telephone: x.status === 'actif' ? x.shop.phone : null, ville: x.shop.city, logo: x.shop.logoUrl }));
  }

  /** Code d'invitation (6 caractères) : rattaché tout de suite. Code boutique (SOKH-4821) : demande envoyée à la boutique. */
  @PourLivreur()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post('boutiques')
  async rejoindre(@MoiLivreur() m: Livreur, @Body() b: CodeDto) {
    const c = await this.db.courier.findUniqueOrThrow({ where: { id: m.sub } });
    const code = b.code.trim().toUpperCase();
    const invite = await this.db.courierLink.findFirst({ where: { phone: c.phone, status: 'invite', code } });
    if (invite) {
      await this.db.courierLink.update({ where: { id: invite.id }, data: { courierId: c.id, name: c.name, status: 'actif', code: null } });
      return { statut: 'actif', boutiques: await this.liens(c.id) };
    }
    const s = await this.db.shop.findFirst({ where: { code, active: true } });
    if (!s) throw new BadRequestException('Code inconnu pour votre numéro. Vérifiez-le avec la boutique.');
    const deja = await this.db.courierLink.findUnique({ where: { shopId_phone: { shopId: s.id, phone: c.phone } } });
    if (deja?.status === 'actif') throw new BadRequestException(`Vous travaillez déjà avec ${s.name}`);
    const data = { courierId: c.id, name: c.name, status: 'demande', code: null };
    await this.db.courierLink.upsert({ where: { shopId_phone: { shopId: s.id, phone: c.phone } }, create: { shopId: s.id, phone: c.phone, ...data }, update: data });
    return { statut: 'demande', boutiques: await this.liens(c.id) };
  }

  @PourLivreur()
  @HttpCode(200)
  @Post('boutiques/:id/:reponse')
  async repondre(@MoiLivreur() m: Livreur, @Param('id') id: string, @Param('reponse') reponse: string) {
    const l = await this.db.courierLink.findFirst({ where: { id, courierId: m.sub, status: { in: ['invite', 'demande', 'actif'] } } });
    if (!l) throw new NotFoundException();
    if (reponse === 'accepter' && l.status === 'invite') await this.db.courierLink.update({ where: { id }, data: { status: 'actif', code: null } });
    else if (reponse === 'quitter') {
      if (await this.db.delivery.count({ where: { shopId: l.shopId, courierId: m.sub, status: { in: EN_COURS } } })) throw new BadRequestException('Terminez d’abord vos missions pour cette boutique');
      await this.db.courierLink.update({ where: { id }, data: { status: 'retire', code: null } });
    } else throw new BadRequestException('Réponse inconnue');
    return { boutiques: await this.liens(m.sub) };
  }

  // ───────────── Missions
  /** Ordre de mission. L'adresse aide à décider ; le nom complet et le numéro du client ne sont donnés que pendant la mission. */
  private mission(d: Mission & { shop: { name: string; phone: string | null; address: string | null; city: string | null } }) {
    const prise = ['acceptee', 'enroute'].includes(d.status);
    return {
      id: d.id, numero: d.number, statut: d.status, motif: d.reason,
      boutique: { nom: d.shop.name, telephone: d.shop.phone, adresse: [d.shop.address, d.shop.city].filter(Boolean).join(', ') || null },
      client: prise ? { nom: d.customerName, telephone: d.customerPhone } : { nom: d.customerName.split(' ')[0], telephone: null },
      adresse: d.address, note: prise ? d.note : null, aEncaisser: d.toCollect + d.fee, frais: d.fee, articles: json(d.items, []), codeVerifie: d.codeOk,
      etapes: { creee: d.createdAt, acceptee: d.acceptedAt, depart: d.startedAt, fin: d.endedAt },
    };
  }

  @PourLivreur()
  @Get('tableau')
  async tableau(@MoiLivreur() m: Livreur) {
    const inclure = { courier: true, shop: { select: { name: true, phone: true, address: true, city: true } } } as const;
    const c = await this.db.courier.findUniqueOrThrow({ where: { id: m.sub } });
    const enCours = await this.db.delivery.findMany({ where: { courierId: m.sub, status: { in: EN_COURS } }, include: inclure, orderBy: { createdAt: 'asc' } });
    const finies = await this.db.delivery.findMany({ where: { courierId: m.sub, status: { in: ['livree', 'echouee'] } }, include: inclure, orderBy: { endedAt: 'desc' }, take: 60 });
    const jour = new Date(new Date().toISOString().slice(0, 10));
    const duJour = await this.db.delivery.aggregate({ where: { courierId: m.sub, status: 'livree', endedAt: { gte: jour } }, _count: true, _sum: { toCollect: true, fee: true } });
    return {
      livreur: this.profil(c), boutiques: await this.liens(m.sub),
      enCours: enCours.map((d) => this.mission(d)), finies: finies.map((d) => this.mission(d)),
      jour: { livrees: duJour._count, encaisse: (duJour._sum.toCollect ?? 0) + (duJour._sum.fee ?? 0), frais: duJour._sum.fee ?? 0 },
    };
  }

  /** Suivi en direct : seule la dernière position est gardée, et seulement pendant une mission. */
  @PourLivreur()
  @HttpCode(200)
  @Post('position')
  async position(@MoiLivreur() m: Livreur, @Body() b: PositionDto) {
    const utile = await this.db.delivery.count({ where: { courierId: m.sub, status: { in: ['acceptee', 'enroute'] } } });
    if (utile) await this.db.courier.update({ where: { id: m.sub }, data: { lat: b.lat, lng: b.lng, accuracy: b.precision, positionAt: new Date() } });
    return { suivi: utile > 0 };
  }

  @PourLivreur()
  @HttpCode(200)
  @Post('missions/:id/accepter')
  async accepter(@MoiLivreur() m: Livreur, @Param('id') id: string) {
    await this.service.trouver(id, { courierId: m.sub });
    const d = await this.service.passer(id, ['assignee'], { status: 'acceptee', acceptedAt: new Date() });
    await this.service.tracer(d, `Livraison acceptée par ${d.courier?.name}`, 'livraison.acceptee');
    return { ok: true };
  }

  @PourLivreur()
  @HttpCode(200)
  @Post('missions/:id/refuser')
  async refuser(@MoiLivreur() m: Livreur, @Param('id') id: string, @Body() b: MotifDto) {
    await this.service.trouver(id, { courierId: m.sub });
    const d = await this.service.passer(id, ['assignee', 'acceptee'], { status: 'refusee', reason: b.motif.trim(), endedAt: new Date() });
    await this.service.tracer(d, `${d.courier?.name} ne peut pas livrer : ${b.motif.trim()}`, 'livraison.refusee');
    return { ok: true };
  }

  @PourLivreur()
  @HttpCode(200)
  @Post('missions/:id/partir')
  async partir(@MoiLivreur() m: Livreur, @Param('id') id: string) {
    await this.service.trouver(id, { courierId: m.sub });
    const d = await this.service.passer(id, ['acceptee'], { status: 'enroute', startedAt: new Date() });
    await this.service.tracer(d, `En route avec ${d.courier?.name}`, 'livraison.enroute');
    return { ok: true };
  }

  @PourLivreur()
  @HttpCode(200)
  @Post('missions/:id/livrer')
  async livrer(@MoiLivreur() m: Livreur, @Param('id') id: string, @Body() b: RemiseDto) {
    await this.service.livrer(await this.service.trouver(id, { courierId: m.sub, status: 'enroute' }), b.code);
    return { ok: true };
  }

  @PourLivreur()
  @HttpCode(200)
  @Post('missions/:id/echec')
  async echec(@MoiLivreur() m: Livreur, @Param('id') id: string, @Body() b: MotifDto) {
    await this.service.trouver(id, { courierId: m.sub });
    const d = await this.service.passer(id, ['enroute'], { status: 'echouee', reason: b.motif.trim(), endedAt: new Date() });
    await this.service.tracer(d, `Livraison non aboutie : ${b.motif.trim()}`, 'livraison.echouee');
    return { ok: true };
  }
}
