import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Ip, Post, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Throttle } from '@nestjs/throttler';
import { Employee } from '@prisma/client';
import { IsBoolean, IsIn, IsOptional, IsString, Length, MaxLength } from 'class-validator';
import { comparer, hacher } from '../core/empreintes';
import { Acteur, Moi, Public, SansAbonnement } from '../core/auth.guard';
import { ContreRobots } from '../core/robots';
import { essayer, leurrer } from '../core/essais';
import { JournalService } from '../core/journal.service';
import { PassageService } from '../core/passage.service';
import {
  ESSAIS_MAX, codeAleatoire, slugifier, telephone, verifierMotDePasse, verifierPin,
} from '../core/outils';
import { PrismaService } from '../core/prisma.service';
import { Role } from '../core/regles';
import { FacturationService } from '../facturation/facturation.service';

class InscriptionDto {
  @IsOptional() @IsString() @MaxLength(64) appareil?: string;
  @IsString() @Length(2, 80) boutique!: string;
  /** Sans nom, celui de la boutique ; il se change dans l'équipe. */
  @IsOptional() @IsString() @Length(2, 80) nom?: string;
  @IsString() telephone!: string;
  @IsString() @Length(8, 100) motDePasse!: string;
  /** Facultatif : le propriétaire se connecte avec son mot de passe, et peut choisir un PIN plus tard. */
  @IsOptional() @IsString() @Length(4, 6) pin?: string;
  @IsOptional() @IsIn(['artisan', 'boutique', 'revendeur', 'prestataire']) profil?: string;
  @IsOptional() @IsString() @MaxLength(120) adresse?: string;
  @IsOptional() @IsString() @MaxLength(60) ville?: string;
}
class ConnexionDto {
  @IsString() telephone!: string;
  @IsString() @MaxLength(100) motDePasse!: string;
  @IsOptional() @IsString() @MaxLength(60) appareil?: string;
  /** Connexion depuis l'interface web (réservée aux abonnés). */
  @IsOptional() @IsBoolean() web?: boolean;
}
class ConnexionEmployeDto {
  @IsString() @Length(4, 12) codeBoutique!: string;
  @IsString() telephone!: string;
  @IsString() @Length(4, 6) pin!: string;
  @IsOptional() @IsString() @MaxLength(60) appareil?: string;
  /** Connexion depuis l'interface web (réservée aux abonnés). */
  @IsOptional() @IsBoolean() web?: boolean;
}
class ChangerMotDePasseDto {
  @IsString() @MaxLength(100) actuel!: string;
  @IsString() @Length(8, 100) nouveau!: string;
}
class PassageDto {
  @IsString() @Length(20, 64) code!: string;
  @IsOptional() @IsString() @MaxLength(60) appareil?: string;
  @IsOptional() @IsBoolean() web?: boolean;
}
class ChangerPinDto {
  @IsString() @Length(4, 6) pin!: string;
}

const DUREE_JETON = '30d';
const DUREE_JETON_WEB = '7d';

@Controller('auth')
export class AuthController {
  constructor(private readonly db: PrismaService, private readonly jwt: JwtService, private readonly journal: JournalService, private readonly facturation: FacturationService, private readonly passages: PassageService) {}

  private async jeton(e: { id: string; shopId: string; role: string; tokenVersion: number }, appareil?: string, web = false) {
    const charge: Omit<Acteur, 'droits'> = { t: 'staff', sub: e.id, shop: e.shopId, role: e.role as Role, v: e.tokenVersion, ...(appareil ? { dev: appareil } : {}), ...(web ? { w: 1 as const } : {}) };
    return this.jwt.signAsync(charge, { expiresIn: web ? DUREE_JETON_WEB : DUREE_JETON });
  }

  private async profil(employeId: string) {
    const e = await this.db.employee.findUniqueOrThrow({ where: { id: employeId }, include: { shop: true } });
    const { rev, ...boutique } = e.shop;
    return { employe: { id: e.id, nom: e.name, telephone: e.phone, role: e.role, droits: e.rights.split(',').filter(Boolean), aMotDePasse: !!e.passwordHash }, boutique };
  }

  /** Création d'une boutique et de son propriétaire. */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ContreRobots('inscription')
  @Post('inscription')
  async inscription(@Body() b: InscriptionDto, @Ip() ip: string) {
    const tel = telephone(b.telephone);
    verifierMotDePasse(b.motDePasse);
    if (b.pin) verifierPin(b.pin);
    if (await this.db.employee.findFirst({ where: { phone: tel, role: 'PROPRIETAIRE' } })) {
      throw new BadRequestException('Ce numéro possède déjà une boutique : connectez-vous.');
    }
    let code = '';
    for (let i = 0; i < 10 && !code; i++) {
      const c = `${slugifier(b.boutique).replace(/-/g, '').slice(0, 4).toUpperCase().padEnd(4, 'X')}-${codeAleatoire(4, '23456789')}`;
      if (!(await this.db.shop.findUnique({ where: { code: c } }))) code = c;
    }
    let slug = slugifier(b.boutique);
    if (await this.db.shop.findUnique({ where: { slug } })) slug = `${slug}-${codeAleatoire(4).toLowerCase()}`;
    const [hash, pin] = await Promise.all([hacher(b.motDePasse, 12), b.pin ? hacher(b.pin, 10) : null]);
    const shop = await this.db.shop.create({
      data: {
        code, slug, name: b.boutique.trim(), profile: b.profil ?? 'boutique', phone: tel, teamLimit: (await this.facturation.tarifs()).equipe, address: b.adresse?.trim(), city: b.ville?.trim(),
        employees: { create: { name: (b.nom ?? b.boutique).trim(), phone: tel, role: 'PROPRIETAIRE', passwordHash: hash, pinHash: pin } },
      },
      include: { employees: true },
    });
    const e = shop.employees[0];
    await this.journal.ecrire({ shopId: shop.id, employeeId: e.id, action: 'boutique.creee', summary: `${shop.name} (${code})`, ip });
    return { jeton: await this.jeton(e, b.appareil), ...(await this.profil(e.id)) };
  }

  /** Connexion par mot de passe (propriétaire, gérant). */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @ContreRobots('connexion')
  @Post('connexion')
  async connexion(@Body() b: ConnexionDto, @Ip() ip: string) {
    const tel = telephone(b.telephone);
    // Le même numéro peut figurer dans plusieurs équipes : chacune est essayée, la boutique de la personne d'abord.
    // Sinon, une boutique qui inscrit le numéro d'un autre propriétaire l'empêcherait de se connecter.
    const candidats = (await this.db.employee.findMany({ where: { phone: tel, active: true, passwordHash: { not: null }, shop: { active: true } }, orderBy: { createdAt: 'asc' } }))
      .sort((x, y) => Number(y.role === 'PROPRIETAIRE') - Number(x.role === 'PROPRIETAIRE')).slice(0, 5);
    if (!candidats.length) {
      await leurrer(b.motDePasse); // temps constant
      throw new UnauthorizedException('Téléphone ou mot de passe incorrect');
    }
    let refus: unknown;
    for (const e of candidats) {
      try {
        const { bon, essais } = await essayer(this.db.employee, e, b.motDePasse, e.passwordHash!);
        if (bon) return await this.entrer(e, b, ip, 'mot de passe');
        refus = await this.echec(e, essais, ip, 'mot de passe');
      } catch (err) {
        refus ??= err; // compte bloqué : les autres équipes restent accessibles
      }
    }
    throw refus;
  }

  /** Connexion d'un employé sur un téléphone : code boutique + téléphone + PIN. */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @ContreRobots('connexion')
  @Post('employe')
  async employe(@Body() b: ConnexionEmployeDto, @Ip() ip: string) {
    const shop = await this.db.shop.findUnique({ where: { code: b.codeBoutique.trim().toUpperCase() } });
    const tel = telephone(b.telephone);
    const e = shop?.active ? await this.db.employee.findUnique({ where: { shopId_phone: { shopId: shop.id, phone: tel } } }) : null;
    if (!e || !e.active || !e.pinHash) {
      await leurrer(b.pin);
      throw new UnauthorizedException('Code boutique, téléphone ou PIN incorrect');
    }
    const { bon, essais } = await essayer(this.db.employee, e, b.pin, e.pinHash);
    if (!bon) throw await this.echec(e, essais, ip, 'PIN');
    return this.entrer(e, b, ip, 'PIN');
  }

  private async entrer(e: Employee, b: { appareil?: string; web?: boolean }, ip: string, quoi: string) {
    await this.db.employee.update({ where: { id: e.id }, data: { lastSeenAt: new Date() } });
    await this.journal.ecrire({ shopId: e.shopId, employeeId: e.id, deviceId: quoi === 'PIN' ? b.appareil : undefined, action: 'connexion', summary: `${e.name} (${quoi})`, ip });
    return { jeton: await this.jeton(e, b.appareil, b.web), ...(await this.profil(e.id)) };
  }

  private async echec(e: Employee, essais: number, ip: string, quoi: string) {
    await this.journal.ecrire({ shopId: e.shopId, employeeId: e.id, action: 'connexion.echec', summary: `${quoi} incorrect (${essais}/${ESSAIS_MAX})`, ip });
    return new UnauthorizedException(essais >= ESSAIS_MAX ? 'Trop d’essais : compte bloqué 15 minutes' : 'Identifiants incorrects');
  }

  /** Ouvrir la boutique ailleurs (téléphone, autre site) sans retaper le mot de passe. */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('passage')
  passage(@Moi() a: Acteur) {
    // Une session de l'interface web est plus courte et réservée aux abonnés : elle n'en ouvre pas une autre.
    if (a.w) throw new ForbiddenException('Connectez-vous avec votre mot de passe');
    return this.passages.creer('staff', a.sub);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @ContreRobots('connexion')
  @Post('passage/ouvrir')
  async ouvrir(@Body() b: PassageDto, @Ip() ip: string) {
    const id = await this.passages.ouvrir('staff', b.code);
    const e = await this.db.employee.findFirst({ where: { id, active: true, shop: { active: true } } });
    if (!e) throw new UnauthorizedException('Ce compte n’est plus actif');
    return this.entrer(e, b, ip, 'lien');
  }

  @SansAbonnement()
  @Get('moi')
  moi(@Moi() a: Acteur) {
    return this.profil(a.sub);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('mot-de-passe')
  @HttpCode(200)
  async motDePasse(@Moi() a: Acteur, @Body() b: ChangerMotDePasseDto, @Ip() ip: string) {
    const e = await this.db.employee.findUniqueOrThrow({ where: { id: a.sub } });
    if (!e.passwordHash || !(await comparer(b.actuel, e.passwordHash))) throw new UnauthorizedException('Mot de passe actuel incorrect');
    verifierMotDePasse(b.nouveau);
    // Changer de mot de passe déconnecte tous les autres appareils.
    const maj = await this.db.employee.update({ where: { id: e.id }, data: { passwordHash: await hacher(b.nouveau, 12), tokenVersion: { increment: 1 } } });
    await this.journal.ecrire({ shopId: e.shopId, employeeId: e.id, action: 'securite.mot_de_passe', summary: 'Mot de passe changé, autres appareils déconnectés', ip });
    return { jeton: await this.jeton(maj, a.dev, !!a.w) };
  }

  @Post('pin')
  @HttpCode(200)
  async pin(@Moi() a: Acteur, @Body() b: ChangerPinDto) {
    verifierPin(b.pin);
    await this.db.employee.update({ where: { id: a.sub }, data: { pinHash: await hacher(b.pin, 10) } });
    await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, action: 'securite.pin', summary: 'Code PIN changé' });
    return { ok: true };
  }

  /** Déconnecte tous les appareils de l'employé. */
  @SansAbonnement()
  @Post('deconnexion-partout')
  @HttpCode(200)
  async partout(@Moi() a: Acteur) {
    await this.db.employee.update({ where: { id: a.sub }, data: { tokenVersion: { increment: 1 } } });
    await this.journal.ecrire({ shopId: a.shop, employeeId: a.sub, action: 'securite.deconnexion_partout' });
    return { ok: true };
  }
}
