import { BadRequestException, Body, Controller, Get, HttpCode, NotFoundException, Param, Patch, Post, Query, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { RELANCE_H, sansReponseDepuis } from '../alertes/veille.service';
import { Administrateur, MoiAdmin, PourAdmin, Public } from '../core/auth.guard';
import { ContreRobots } from '../core/robots';
import { JournalService } from '../core/journal.service';
import { ESSAIS_MAX, telephone } from '../core/outils';
import { essayer, leurrer } from '../core/essais';
import { PrismaService } from '../core/prisma.service';
import { CHAMPS_BADGES, FacturationService, MOYENS_DECLARES, PACKS, REGLAGES, abonne, badges, enEssai, limiteRetard, pack } from '../facturation/facturation.service';
import { JournalAdminService } from './journal-admin.service';

class ConnexionAdminDto {
  @IsString() telephone!: string;
  @IsString() @MaxLength(100) motDePasse!: string;
}
class MotifDto {
  @IsString() @Length(3, 200) motif!: string;
}
class MajBoutiqueDto {
  @IsOptional() @IsBoolean() verifiee?: boolean;
  @IsOptional() @IsBoolean() suspendue?: boolean;
  /** Taille du pack équipe, sans compter le propriétaire. */
  @IsOptional() @IsInt() @Min(0) @Max(200) equipe?: number;
  /** Tarifs propres à cette boutique ; null pour revenir au tarif général. */
  @ValidateIf((o) => o.commission !== null && o.commission !== undefined) @IsInt() @Min(0) @Max(50) commission?: number | null;
  @ValidateIf((o) => o.mensuel !== null && o.mensuel !== undefined) @IsInt() @Min(0) @Max(1_000_000) mensuel?: number | null;
  @IsOptional() @IsBoolean() vedette?: boolean;
  /** Compte entier coupé : plus personne de la boutique ne peut se connecter. */
  @IsOptional() @IsBoolean() active?: boolean;
}
class MajLivreurDto {
  @IsBoolean() actif!: boolean;
}
class PaiementAdminDto {
  @IsIn(['abonnement', 'commission']) type!: 'abonnement' | 'commission';
  @IsOptional() @IsInt() @Min(1) @Max(24) mois?: number;
  @IsOptional() @IsIn([...PACKS]) pack?: number;
  @IsOptional() @IsInt() @Min(1) montant?: number;
  @IsIn([...MOYENS_DECLARES, 'offert']) moyen!: string;
  @IsOptional() @IsString() @MaxLength(60) reference?: string;
}
const LIEN = /^(https:\/\/[^\s"'<>]{4,300})?$/;
class ReglagesDto {
  @IsOptional() @IsString() @MaxLength(20) wave?: string;
  @IsOptional() @IsString() @MaxLength(20) om?: string;
  // Lien marchand Wave : jamais une autre adresse, les boutiques vont y payer.
  @IsOptional() @Matches(/^(https:\/\/pay\.wave\.com\/[A-Za-z0-9_\-/]+)?$/, { message: 'Le lien doit commencer par https://pay.wave.com/' }) waveLien?: string;
  @IsOptional() @IsString() @MaxLength(20) whatsapp?: string;
  // Adresses de téléchargement (Play Store ou fichier) affichées sur le site.
  @IsOptional() @Matches(LIEN, { message: 'Le lien de Pro doit commencer par https://' }) appPro?: string;
  @IsOptional() @Matches(LIEN, { message: 'Le lien de Market doit commencer par https://' }) appMarket?: string;
  @IsOptional() @Matches(LIEN, { message: 'Le lien de Livreur doit commencer par https://' }) appLivreur?: string;
}

const BOUTIQUE = {
  id: true, code: true, slug: true, name: true, profile: true, phone: true, city: true, address: true, active: true,
  marketEnabled: true, marketSuspended: true, marketPaused: true, marketGraceUntil: true, teamLimit: true, commissionRate: true, monthlyPrice: true, featured: true, verificationAskedAt: true, createdAt: true, ...CHAMPS_BADGES,
} as const;
const TELEPHONES = new Set<string>(['wave', 'om', 'whatsapp']);
const debutDuMois = () => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));

/** Administration de la plateforme : encaissements, badges, commissions. */
@PourAdmin()
@Controller('admin')
export class AdminController {
  constructor(
    private readonly db: PrismaService,
    private readonly jwt: JwtService,
    private readonly facturation: FacturationService,
    private readonly journal: JournalService,
    private readonly trace: JournalAdminService,
  ) {}

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @ContreRobots('connexion')
  @Post('connexion')
  async connexion(@Body() b: ConnexionAdminDto) {
    const a = await this.db.admin.findUnique({ where: { phone: telephone(b.telephone) } });
    if (!a) {
      await leurrer(b.motDePasse);
      throw new UnauthorizedException('Téléphone ou mot de passe incorrect');
    }
    const { bon, essais } = await essayer(this.db.admin, a, b.motDePasse, a.passwordHash);
    if (!bon) throw new UnauthorizedException(essais >= ESSAIS_MAX ? 'Trop d’essais : compte bloqué 15 minutes' : 'Téléphone ou mot de passe incorrect');
    const charge: Administrateur = { t: 'admin', sub: a.id, v: a.tokenVersion };
    return { jeton: await this.jwt.signAsync(charge, { expiresIn: '12h' }), nom: a.name };
  }

  @Get('resume')
  async resume() {
    await this.facturation.tarifs();
    const mois = debutDuMois();
    const maintenant = new Date();
    const [boutiques, abonnees, essais, enLigne, attente, verifications, dues, payees, encaisse, ventes, acces, sansReponse, problemes] = await Promise.all([
      this.db.shop.count({ where: { deletedAt: null } }),
      this.db.shop.count({ where: { subscriptionUntil: { gt: maintenant }, OR: [{ trialUntil: null }, { subscriptionUntil: { gt: this.db.shop.fields.trialUntil } }] } }),
      this.db.shop.count({ where: { subscriptionUntil: { gt: maintenant, lte: this.db.shop.fields.trialUntil } } }),
      this.db.shop.count({ where: { marketEnabled: true, active: true, marketSuspended: false } }),
      this.db.payment.count({ where: { status: 'attente' } }),
      this.db.shop.count({ where: { verificationAskedAt: { not: null }, verifiedAt: null } }),
      this.db.commission.aggregate({ where: { status: 'due' }, _sum: { amount: true } }),
      this.db.payment.aggregate({ where: { kind: 'commission', status: 'valide' }, _sum: { amount: true } }),
      this.db.payment.aggregate({ where: { status: 'valide', decidedAt: { gte: mois } }, _sum: { amount: true } }),
      this.db.commission.aggregate({ where: { status: 'due', createdAt: { gte: mois } }, _sum: { base: true }, _count: true }),
      this.db.accessRequest.count({ where: { status: 'attente' } }),
      this.db.marketOrder.count({ where: sansReponseDepuis(RELANCE_H) }),
      this.db.dispute.count({ where: { status: { not: 'clos' } } }),
    ]);
    return {
      boutiques, abonnees, essais, enLigne, paiementsEnAttente: attente, verifications,
      commissionsAEncaisser: (dues._sum.amount ?? 0) - (payees._sum.amount ?? 0),
      encaisseMois: encaisse._sum.amount ?? 0, ventesMois: ventes._sum.base ?? 0, nbVentesMois: ventes._count, acces, sansReponse, problemes,
    };
  }

  // ───────────── Paiements
  @Get('paiements')
  async paiements(@Query('statut') statut?: string) {
    const l = await this.db.payment.findMany({
      where: { status: statut || undefined }, orderBy: { createdAt: statut === 'attente' ? 'asc' : 'desc' }, take: 200,
      include: { shop: { select: { id: true, name: true, code: true, phone: true } } },
    });
    return l.map((p) => ({ ...this.facturation.paiement(p), boutique: p.shop }));
  }

  @HttpCode(200)
  @Post('paiements/:id/valider')
  async valider(@MoiAdmin() m: Administrateur, @Param('id') id: string) {
    const p = await this.facturation.decider(id, m.sub, true);
    await this.trace.ecrire(m, 'paiement', `Paiement de ${p.montant} F validé (${p.type})`);
    return p;
  }

  @HttpCode(200)
  @Post('paiements/:id/refuser')
  async refuser(@MoiAdmin() m: Administrateur, @Param('id') id: string, @Body() b: MotifDto) {
    const p = await this.facturation.decider(id, m.sub, false, b.motif);
    await this.trace.ecrire(m, 'paiement', `Paiement de ${p.montant} F refusé : ${b.motif.trim()}`);
    return p;
  }

  // ───────────── Boutiques
  @Get('boutiques')
  async boutiques(@Query('q') q?: string, @Query('filtre') filtre?: string) {
    const mot = q?.trim();
    // PostgreSQL distingue les majuscules, SQLite non : on essaie les écritures courantes du nom.
    const noms = mot ? [...new Set([mot, mot.toLowerCase(), mot.toUpperCase(), mot[0].toUpperCase() + mot.slice(1).toLowerCase()])] : [];
    const l = await this.db.shop.findMany({
      where: {
        deletedAt: null,
        ...(mot ? { OR: [...noms.map((n) => ({ name: { contains: n } })), { code: { contains: mot.toUpperCase() } }, { phone: { contains: mot.replace(/\s/g, '') } }] } : {}),
        ...(filtre === 'pro' ? { AND: [{ subscriptionUntil: { gt: new Date() } }, { OR: [{ trialUntil: null }, { subscriptionUntil: { gt: this.db.shop.fields.trialUntil } }] }] } : {}),
        ...(filtre === 'essai' ? { subscriptionUntil: { gt: new Date(), lte: this.db.shop.fields.trialUntil } } : {}),
        ...(filtre === 'verification' ? { verificationAskedAt: { not: null }, verifiedAt: null } : {}),
        ...(filtre === 'suspendue' ? { marketSuspended: true } : {}),
        ...(filtre === 'doit' ? { commissions: { some: { status: 'due' } } } : {}),
      },
      select: BOUTIQUE, orderBy: { createdAt: 'desc' }, take: 200,
    });
    const shopId = { in: l.map((s) => s.id) };
    const [dues, anciennes, payees] = await Promise.all([
      this.db.commission.groupBy({ by: ['shopId'], where: { shopId, status: 'due' }, _sum: { amount: true } }),
      this.db.commission.groupBy({ by: ['shopId'], where: { shopId, status: 'due', createdAt: { lt: limiteRetard() } }, _sum: { amount: true } }),
      this.db.payment.groupBy({ by: ['shopId'], where: { shopId, kind: 'commission', status: 'valide' }, _sum: { amount: true } }),
    ]);
    const de = (t: { shopId: string; _sum: { amount: number | null } }[], id: string) => t.find((x) => x.shopId === id)?._sum.amount ?? 0;
    const r = l.map((s) => ({ ...this.fiche(s), solde: de(dues, s.id) - de(payees, s.id), enRetard: Math.max(0, de(anciennes, s.id) - de(payees, s.id)) }));
    return filtre === 'doit' ? r.filter((s) => s.solde > 0).sort((a, b) => b.solde - a.solde) : r;
  }

  private fiche<T extends Parameters<typeof badges>[0]>(s: T) {
    const { _count, ...reste } = s;
    return { ...reste, badges: badges(s), abonnee: abonne(s), essai: enEssai(s), pack: pack(s), ventesMarket: _count.commissions };
  }

  @Get('boutiques/:id')
  async boutique(@Param('id') id: string) {
    const s = await this.db.shop.findUnique({ where: { id, deletedAt: null }, select: { ...BOUTIQUE, employees: { where: { role: 'PROPRIETAIRE' }, select: { name: true, phone: true } } } });
    if (!s) throw new NotFoundException('Boutique introuvable');
    const [equipe, etat, annulees, nonCloturees] = await Promise.all([
      this.db.employee.count({ where: { shopId: id, active: true, role: { not: 'PROPRIETAIRE' } } }),
      this.facturation.etat(id),
      this.db.marketOrder.count({ where: { shopId: id, status: 'annulee' } }),
      // Commandes jamais clôturées depuis une semaine : souvent une vente faite mais non déclarée.
      this.db.marketOrder.findMany({
        where: { shopId: id, status: { in: ['recue', 'preparation', 'prete'] }, receivedAt: null, createdAt: { lt: new Date(Date.now() - 7 * 86_400_000) } },
        select: { id: true, number: true, total: true, status: true, createdAt: true, customer: { select: { name: true, phone: true } } },
        orderBy: { createdAt: 'asc' }, take: 50,
      }),
    ]);
    const { employees, ...shop } = s;
    return { ...this.fiche(shop), proprietaire: employees[0] ?? null, equipe, etat, commandes: { annulees, nonCloturees } };
  }

  @Patch('boutiques/:id')
  async majBoutique(@MoiAdmin() m: Administrateur, @Param('id') id: string, @Body() b: MajBoutiqueDto) {
    const s = await this.db.shop.findUnique({ where: { id, deletedAt: null }, select: { name: true } });
    if (!s) throw new NotFoundException('Boutique introuvable');
    const faits: string[] = [];
    if (b.verifiee !== undefined) faits.push(b.verifiee ? 'Badge Vérifié accordé' : 'Badge Vérifié retiré');
    if (b.suspendue !== undefined) faits.push(b.suspendue ? 'Vitrine suspendue' : 'Vitrine rétablie');
    if (b.equipe !== undefined) faits.push(`Équipe : ${b.equipe} membres`);
    if (b.commission !== undefined) faits.push(b.commission === null ? 'Commission au tarif général' : `Commission : ${b.commission} %`);
    if (b.mensuel !== undefined) faits.push(b.mensuel === null ? 'Abonnement au tarif général' : `Abonnement : ${b.mensuel} F par mois`);
    if (b.vedette !== undefined) faits.push(b.vedette ? 'Pack 4 : boutique mise en avant' : 'Pack 4 retiré (mise en avant)');
    if (b.active !== undefined) faits.push(b.active ? 'Compte rétabli' : 'Compte bloqué');
    await this.db.shop.update({
      where: { id },
      data: {
        teamLimit: b.equipe, commissionRate: b.commission, monthlyPrice: b.mensuel, featured: b.vedette, active: b.active,
        ...(b.verifiee === undefined ? {} : { verifiedAt: b.verifiee ? new Date() : null, verificationAskedAt: null }),
        marketSuspended: b.suspendue,
      },
    });
    if (faits.length) {
      await this.journal.ecrire({ shopId: id, action: 'facturation.plateforme', summary: `${faits.join(' · ')} par GalsenEAT` });
      await this.trace.ecrire(m, 'boutique', `${s.name} : ${faits.join(' · ')}`);
    }
    return this.boutique(id);
  }

  @Post('boutiques/:id/paiements')
  async enregistrer(@MoiAdmin() m: Administrateur, @Param('id') id: string, @Body() b: PaiementAdminDto) {
    const p = await this.facturation.enregistrer(id, m.sub, b);
    const s = await this.db.shop.findUniqueOrThrow({ where: { id }, select: { name: true } });
    await this.trace.ecrire(m, 'paiement', `${s.name} : ${b.type === 'abonnement' ? `Pack ${p.pack} ${b.mois ?? 1} mois` : `commissions, ${b.montant} F`} enregistré (${b.moyen})`);
    return p;
  }

  /** Commission annulée (retour de marchandise, erreur…) : elle reste visible avec son motif. */
  @HttpCode(200)
  @Post('commissions/:id/annuler')
  async annulerCommission(@MoiAdmin() m: Administrateur, @Param('id') id: string, @Body() b: MotifDto) {
    const { count } = await this.db.commission.updateMany({ where: { id, status: 'due' }, data: { status: 'annulee', reason: b.motif.trim() } });
    if (!count) throw new BadRequestException('Commission introuvable ou déjà annulée');
    const c = await this.db.commission.findUniqueOrThrow({ where: { id } });
    await this.journal.ecrire({ shopId: c.shopId, action: 'facturation.commission_annulee', entityId: id, summary: `Commission ${c.number} (${c.amount} F) annulée : ${b.motif.trim()}` });
    await this.trace.ecrire(m, 'commission', `Commission ${c.number} (${c.amount} F) annulée : ${b.motif.trim()}`);
    return { ok: true };
  }

  // ───────────── Livreurs
  @Get('livreurs')
  async livreurs(@Query('q') q = '') {
    const mot = q.trim();
    const l = await this.db.courier.findMany({
      where: mot ? { OR: [{ name: { contains: mot } }, { phone: { contains: mot.replace(/\s/g, '') } }] } : {},
      select: {
        id: true, name: true, phone: true, city: true, vehicle: true, active: true, available: true, createdAt: true,
        links: { where: { status: 'actif' }, select: { shop: { select: { name: true } } } },
        _count: { select: { deliveries: { where: { status: 'livree' } } } },
      },
      orderBy: { createdAt: 'desc' }, take: 200,
    });
    return l.map(({ links, _count, ...c }) => ({ ...c, boutiques: links.map((x) => x.shop.name), livrees: _count.deliveries }));
  }

  /** Suspendre un livreur coupe ses sessions tout de suite ; ses missions en cours restent à réattribuer par les boutiques. */
  @Patch('livreurs/:id')
  async majLivreur(@MoiAdmin() m: Administrateur, @Param('id') id: string, @Body() b: MajLivreurDto) {
    const { count } = await this.db.courier.updateMany({ where: { id }, data: { active: b.actif, ...(b.actif ? {} : { tokenVersion: { increment: 1 }, available: false, lat: null, lng: null, positionAt: null }) } });
    if (!count) throw new NotFoundException('Livreur introuvable');
    const c = await this.db.courier.findUniqueOrThrow({ where: { id }, select: { name: true } });
    await this.trace.ecrire(m, 'livreur', `Livreur ${c.name} ${b.actif ? 'rétabli' : 'suspendu'}`);
    return { ok: true };
  }

  // ───────────── Réglages
  @Get('reglages')
  reglages() {
    return this.facturation.reglages();
  }

  @Patch('reglages')
  async majReglages(@MoiAdmin() m: Administrateur, @Body() b: ReglagesDto) {
    for (const key of REGLAGES) {
      let value = b[key]?.trim();
      if (value === undefined) continue;
      if (value && TELEPHONES.has(key)) value = telephone(value);
      await this.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
    }
    await this.trace.ecrire(m, 'reglages', 'Réglages mis à jour');
    return this.facturation.reglages();
  }
}
