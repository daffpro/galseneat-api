import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, HttpException, Ip, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, Matches, Max, Min, IsString, Length, MaxLength } from 'class-validator';
import { hacher } from '../core/empreintes';
import { Throttle } from '@nestjs/throttler';
import { SuppressionService } from '../comptes/suppression.service';
import { Acteur, Moi, Roles, SansAbonnement } from '../core/auth.guard';
import { JournalService } from '../core/journal.service';
import { codeAleatoire, json, photoHebergee, telephone, verifierMotDePasse, verifierPin } from '../core/outils';
import { PrismaService } from '../core/prisma.service';
import { DROITS, ROLES, Role } from '../core/regles';
import { MESSAGES_PACK, accesMarket, pack } from '../facturation/facturation.service';
import { Horaires, horaires } from '../reservation/reservation.service';

class BoutiqueDto {
  @IsOptional() @IsString() @Length(2, 80) name?: string;
  @IsOptional() @IsIn(['artisan', 'boutique', 'revendeur', 'prestataire']) profile?: string;
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @IsString() @MaxLength(120) address?: string;
  @IsOptional() @IsString() @MaxLength(60) city?: string;
  @IsOptional() @IsString() @MaxLength(600) description?: string;
  @IsOptional() @IsString() @MaxLength(300) logoUrl?: string;
  @IsOptional() @IsString() @MaxLength(300) coverUrl?: string;
  @IsOptional() @IsBoolean() marketEnabled?: boolean;
  @IsOptional() @IsBoolean() delivery?: boolean;
  @IsOptional() @IsBoolean() pickup?: boolean;
  /** Rendez-vous : { "1": ["09:00", "19:00"], "0": null… }, 0 = dimanche. */
  @IsOptional() @IsObject() horaires?: Record<string, unknown>;
  @IsOptional() @IsInt() @Min(1) @Max(20) capacite?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(200) @Matches(/^\d{4}-\d{2}-\d{2}$/, { each: true }) fermetures?: string[];
  /** Cuisine : délai de préparation (min), frais de livraison, quartiers livrés, minimum, pause jusqu'à (ISO, vide pour reprendre). */
  @IsOptional() @IsInt() @Min(5) @Max(600) delaiPreparation?: number;
  @IsOptional() @IsInt() @Min(0) @Max(50000) fraisLivraison?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(40) @IsString({ each: true }) @MaxLength(60, { each: true }) zones?: string[];
  @IsOptional() @IsInt() @Min(0) @Max(500000) minimum?: number;
  @IsOptional() @IsString() @MaxLength(40) pauseJusqua?: string;
}
class EmployeDto {
  @IsString() @Length(2, 80) nom!: string;
  @IsString() telephone!: string;
  @IsIn(ROLES) role!: Role;
  @IsString() @Length(4, 6) pin!: string;
  @IsOptional() @IsArray() @IsIn(DROITS, { each: true }) droits?: string[];
  @IsOptional() @IsString() @Length(8, 100) motDePasse?: string;
}
class MajEmployeDto {
  @IsOptional() @IsString() @Length(2, 80) nom?: string;
  @IsOptional() @IsIn(ROLES) role?: Role;
  @IsOptional() @IsBoolean() actif?: boolean;
  @IsOptional() @IsString() @Length(4, 6) pin?: string;
  @IsOptional() @IsArray() @IsIn(DROITS, { each: true }) droits?: string[];
  @IsOptional() @IsString() @Length(8, 100) motDePasse?: string;
}
class SuppressionDto {
  @IsString() @MaxLength(100) motDePasse!: string;
}
class AppareilDto {
  @IsString() @Length(8, 64) id!: string;
  @IsString() @Length(1, 60) nom!: string;
  @IsOptional() @IsString() @MaxLength(30) plateforme?: string;
}

const HEURE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Sept jours, chacun fermé ou « ouverture, fermeture » dans l'ordre. */
function verifierHoraires(h: Record<string, unknown>): Horaires {
  return Object.fromEntries(
    ['0', '1', '2', '3', '4', '5', '6'].map((j) => {
      const v = h[j];
      if (v === null || v === undefined) return [j, null];
      if (!Array.isArray(v) || v.length !== 2 || !v.every((x) => HEURE.test(String(x))) || String(v[0]) >= String(v[1])) throw new BadRequestException('Horaires invalides : l’ouverture doit précéder la fermeture');
      return [j, [String(v[0]), String(v[1])]];
    }),
  );
}
const lisible = <T extends { hours: string | null; closedDays: string; deliveryZones: string }>({ hours, closedDays, deliveryZones, ...s }: T) => ({ ...s, horaires: horaires({ hours }), fermetures: json<string[]>(closedDays, []), zones: json<string[]>(deliveryZones, []) });

const SANS_SECRETS = { id: true, name: true, phone: true, role: true, rights: true, active: true, lastSeenAt: true, createdAt: true, lockedUntil: true } as const;

@Controller()
export class BoutiqueController {
  constructor(private readonly db: PrismaService, private readonly journal: JournalService, private readonly suppression: SuppressionService) {}

  // ───────────── Boutique
  @Get('boutique')
  async boutique(@Moi() a: Acteur) {
    const { rev, ...s } = await this.db.shop.findUniqueOrThrow({ where: { id: a.shop } });
    return lisible(s);
  }

  @Roles('PROPRIETAIRE', 'GERANT')
  @Patch('boutique')
  async majBoutique(@Moi() a: Acteur, @Body() b: BoutiqueDto, @Ip() ip: string) {
    const { horaires: h, capacite, fermetures, delaiPreparation, fraisLivraison, zones, minimum, pauseJusqua, ...champs } = b;
    const pause = pauseJusqua === undefined ? undefined : pauseJusqua ? new Date(pauseJusqua) : null;
    if (pause && Number.isNaN(pause.getTime())) throw new BadRequestException('Date de pause invalide');
    if (b.marketEnabled) {
      const p = await this.db.shop.findUniqueOrThrow({ where: { id: a.shop }, select: { subscriptionUntil: true, marketGraceUntil: true } });
      if (!accesMarket(p)) throw new HttpException('Vendre sur GalsenEAT Market fait partie des packs, dès le Pack 1 (2 500 F par mois).', 402);
    }
    const auj = new Date().toISOString().slice(0, 10);
    const { rev, ...s } = await this.db.shop.update({
      where: { id: a.shop },
      data: {
        ...champs,
        // Seulement des photos déposées chez nous ; vide pour retirer l'image.
        logoUrl: b.logoUrl === undefined ? undefined : photoHebergee(b.logoUrl), coverUrl: b.coverUrl === undefined ? undefined : photoHebergee(b.coverUrl),
        phone: b.phone ? telephone(b.phone) : undefined, capacity: capacite,
        prepMinutes: delaiPreparation, deliveryFee: fraisLivraison, minOrder: minimum, pausedUntil: pause,
        deliveryZones: zones ? JSON.stringify([...new Set(zones.map((z) => z.trim()).filter(Boolean))]) : undefined, hours: h ? JSON.stringify(verifierHoraires(h)) : undefined,
        // Les jours passés ne servent plus à rien.
        closedDays: fermetures ? JSON.stringify([...new Set(fermetures)].filter((d) => d >= auj).sort()) : undefined,
      },
    });
    await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, deviceId: a.dev, action: 'boutique.modifiee', details: b, ip });
    return lisible(s);
  }

  /** Suppression définitive de la boutique et de toute son équipe, avec le mot de passe du propriétaire. */
  @SansAbonnement()
  @Roles('PROPRIETAIRE')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @Post('boutique/supprimer')
  supprimer(@Moi() a: Acteur, @Body() b: SuppressionDto) {
    return this.suppression.boutique(a.shop, a.sub, b.motDePasse);
  }

  // ───────────── Employés (propriétaire)
  /** L'équipe fait partie du Pack 2 : 5 membres actifs compris, en plus du propriétaire. */
  private async placeLibre(shopId: string) {
    const s = await this.db.shop.findUniqueOrThrow({ where: { id: shopId }, select: { subscriptionUntil: true, plan: true, teamLimit: true } });
    if (pack(s) < 2) throw new HttpException(MESSAGES_PACK[2], 402);
    const actifs = await this.db.employee.count({ where: { shopId, active: true, role: { not: 'PROPRIETAIRE' } } });
    if (actifs >= s.teamLimit) throw new BadRequestException(`Votre équipe est complète (${s.teamLimit} membres). Désactivez un membre ou demandez un pack plus grand à GalsenEAT.`);
  }

  @Roles('PROPRIETAIRE', 'GERANT')
  @Get('employes')
  employes(@Moi() a: Acteur) {
    return this.db.employee.findMany({ where: { shopId: a.shop }, select: SANS_SECRETS, orderBy: [{ active: 'desc' }, { name: 'asc' }] });
  }

  @Roles('PROPRIETAIRE')
  @Post('employes')
  async ajouter(@Moi() a: Acteur, @Body() b: EmployeDto, @Ip() ip: string) {
    const tel = telephone(b.telephone);
    verifierPin(b.pin);
    if (b.motDePasse) verifierMotDePasse(b.motDePasse);
    if (b.role === 'PROPRIETAIRE') throw new BadRequestException('Une boutique n’a qu’un propriétaire');
    await this.placeLibre(a.shop);
    if (await this.db.employee.findUnique({ where: { shopId_phone: { shopId: a.shop, phone: tel } } })) throw new BadRequestException('Ce numéro est déjà dans l’équipe');
    const e = await this.db.employee.create({
      data: {
        shopId: a.shop, name: b.nom.trim(), phone: tel, role: b.role, rights: (b.droits ?? []).join(','), pinHash: await hacher(b.pin, 10),
        passwordHash: b.motDePasse && b.role === 'GERANT' ? await hacher(b.motDePasse, 12) : null,
      },
      select: SANS_SECRETS,
    });
    await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, deviceId: a.dev, action: 'employe.ajoute', entity: 'employee', entityId: e.id, summary: `${e.name} (${e.role})`, ip });
    return e;
  }

  @Roles('PROPRIETAIRE')
  @Patch('employes/:id')
  async modifier(@Moi() a: Acteur, @Param('id') id: string, @Body() b: MajEmployeDto, @Ip() ip: string) {
    const e = await this.db.employee.findFirst({ where: { id, shopId: a.shop } });
    if (!e) throw new NotFoundException();
    if (e.role === 'PROPRIETAIRE' && (b.role && b.role !== 'PROPRIETAIRE' || b.actif === false)) throw new ForbiddenException('Le propriétaire ne peut pas être rétrogradé ni désactivé');
    if (b.role === 'PROPRIETAIRE' && e.role !== 'PROPRIETAIRE') throw new BadRequestException('Une boutique n’a qu’un propriétaire');
    if (b.pin) verifierPin(b.pin);
    if (b.motDePasse) verifierMotDePasse(b.motDePasse);
    if (b.actif === true && !e.active) await this.placeLibre(a.shop);
    const coupe = b.actif === false || (b.role && b.role !== e.role) || !!b.pin || !!b.motDePasse;
    const maj = await this.db.employee.update({
      where: { id },
      data: {
        name: b.nom?.trim(), role: b.role, active: b.actif, rights: b.droits?.join(','),
        pinHash: b.pin ? await hacher(b.pin, 10) : undefined,
        passwordHash: b.motDePasse ? await hacher(b.motDePasse, 12) : undefined,
        failedLogins: b.pin || b.motDePasse ? 0 : undefined, lockedUntil: b.pin || b.motDePasse ? null : undefined,
        // Désactivation, changement de rôle ou de code : ses sessions sont coupées immédiatement.
        tokenVersion: coupe ? { increment: 1 } : undefined,
      },
      select: SANS_SECRETS,
    });
    await this.journal.ecrire({
      shopId: a.shop, employeeId: a.sub, deviceId: a.dev, entity: 'employee', entityId: id, ip,
      action: b.actif === false ? 'employe.desactive' : b.actif === true ? 'employe.reactive' : 'employe.modifie',
      summary: `${maj.name}${b.role ? ` → ${b.role}` : ''}${b.droits ? ` · accès : ${b.droits.join(', ') || 'aucun en plus'}` : ''}${b.pin ? ' · nouveau PIN' : ''}`,
    });
    return maj;
  }

  @Roles('PROPRIETAIRE')
  @Delete('employes/:id')
  async retirer(@Moi() a: Acteur, @Param('id') id: string, @Ip() ip: string) {
    const e = await this.db.employee.findFirst({ where: { id, shopId: a.shop } });
    if (!e) throw new NotFoundException();
    if (e.role === 'PROPRIETAIRE') throw new ForbiddenException();
    // On ne supprime pas (le journal garde son nom) : on désactive et on coupe ses sessions.
    await this.db.employee.update({ where: { id }, data: { active: false, tokenVersion: { increment: 1 } } });
    await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, action: 'employe.retire', entity: 'employee', entityId: id, summary: e.name, ip });
    return { ok: true };
  }

  // ───────────── Appareils
  @Post('appareils')
  async enregistrer(@Moi() a: Acteur, @Body() b: AppareilDto) {
    const deja = await this.db.device.findUnique({ where: { id: b.id } });
    if (deja && deja.shopId !== a.shop) throw new ForbiddenException();
    if (deja?.revoked) throw new ForbiddenException('Appareil retiré par le propriétaire');
    let code = deja?.code;
    for (let i = 0; !code && i < 30; i++) {
      const c = codeAleatoire(2);
      if (!(await this.db.device.findUnique({ where: { shopId_code: { shopId: a.shop, code: c } } }))) code = c;
    }
    const d = await this.db.device.upsert({
      where: { id: b.id },
      create: { id: b.id, shopId: a.shop, employeeId: a.sub, code: code!, name: b.nom, platform: b.plateforme },
      update: { employeeId: a.sub, name: b.nom, platform: b.plateforme },
    });
    if (!deja) await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, deviceId: d.id, action: 'appareil.ajoute', summary: `${d.name} (${d.code})` });
    return d;
  }

  @Roles('PROPRIETAIRE', 'GERANT')
  @Get('appareils')
  appareils(@Moi() a: Acteur) {
    return this.db.device.findMany({ where: { shopId: a.shop }, include: { employee: { select: { name: true } } }, orderBy: { lastSyncAt: 'desc' } });
  }

  @Roles('PROPRIETAIRE')
  @Post('appareils/:id/retirer')
  @HttpCode(200)
  async revoquer(@Moi() a: Acteur, @Param('id') id: string) {
    const d = await this.db.device.findFirst({ where: { id, shopId: a.shop } });
    if (!d) throw new NotFoundException();
    await this.db.device.update({ where: { id }, data: { revoked: true } });
    await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, action: 'appareil.retire', summary: d.name });
    return { ok: true };
  }

  // ───────────── Journal
  @Roles('PROPRIETAIRE', 'GERANT')
  @Get('journal')
  async lireJournal(
    @Moi() a: Acteur,
    @Query('employe') employe?: string,
    @Query('action') action?: string,
    @Query('depuis') depuis?: string,
    @Query('jusqua') jusqua?: string,
    @Query('avant') avant?: string,
  ) {
    const lignes = await this.db.activityLog.findMany({
      where: {
        shopId: a.shop,
        employeeId: employe || undefined,
        action: action ? { startsWith: action } : undefined,
        at: { gte: depuis ? new Date(depuis) : undefined, lte: jusqua ? new Date(jusqua) : undefined },
        id: avant ? { lt: Number(avant) } : undefined,
      },
      include: { employee: { select: { name: true, role: true } } },
      orderBy: { id: 'desc' },
      take: 100,
    });
    return { lignes, suite: lignes.length === 100 ? lignes[lignes.length - 1].id : null };
  }
}

export { codeAleatoire };
