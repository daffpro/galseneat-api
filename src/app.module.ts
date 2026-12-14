import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { ThrottlerModule } from '@nestjs/throttler';
import { AccesController, AccesAdminController } from './acces/acces.controller';
import { AccesService } from './acces/acces.service';
import { AdminController } from './admin/admin.controller';
import { GestionController, TarifsController } from './admin/gestion.controller';
import { StatistiquesController } from './admin/statistiques.controller';
import { JournalAdminService } from './admin/journal-admin.service';
import { AlertesController } from './alertes/alertes.controller';
import { VeilleService } from './alertes/veille.service';
import { AuthController } from './auth/auth.controller';
import { LitigesAdminController, LitigesBoutiqueController, LitigesClientController } from './litiges/litiges.controller';
import { LitigesService } from './litiges/litiges.service';
import { SuppressionService } from './comptes/suppression.service';
import { BoutiqueController } from './boutique/boutique.controller';
import { AuthGuard } from './core/auth.guard';
import { CloudflareService } from './core/cloudflare.service';
import { JournalService } from './core/journal.service';
import { PassageService } from './core/passage.service';
import { PrismaService } from './core/prisma.service';
import { LimiteGuard, RobotsInterceptor } from './core/robots';
import { SanteController } from './core/sante.controller';
import { FacturationController } from './facturation/facturation.controller';
import { FacturationService } from './facturation/facturation.service';
import { LivraisonController, SuiviController } from './livraison/livraison.controller';
import { LivraisonService } from './livraison/livraison.service';
import { LivreurController } from './livraison/livreur.controller';
import { CommandesService } from './market/commandes.service';
import { MarketController } from './market/market.controller';
import { PublicationsController, SignalementsController, SocialController } from './social/social.controller';
import { SocialService } from './social/social.service';
import { MediasController } from './medias/medias.controller';
import { PrixService } from './prix/prix.service';
import { AvisController, ReservationController } from './reservation/reservation.controller';
import { ReservationService } from './reservation/reservation.service';
import { SyncController } from './sync/sync.controller';
import { SyncService } from './sync/sync.service';
import { VersionsAdminController, VersionsController } from './versions/versions.controller';
import { VersionsInterceptor } from './versions/versions.interceptor';
import { VersionsService } from './versions/versions.service';

@Module({
  imports: [
    JwtModule.register({ global: true, secret: process.env.JWT_SECRET }),
    // Limite globale par adresse ; les routes de connexion ont leurs propres limites plus strictes.
    ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 300 }], errorMessage: 'Trop de tentatives : réessayez dans une minute.' }),
  ],
  controllers: [SanteController, AuthController, BoutiqueController, SyncController, MediasController, MarketController, FacturationController, AdminController, GestionController, StatistiquesController, TarifsController, LivraisonController, SuiviController, LivreurController, SocialController, PublicationsController, SignalementsController, ReservationController, AvisController, AccesController, AccesAdminController, AlertesController, LitigesClientController, LitigesBoutiqueController, LitigesAdminController, VersionsController, VersionsAdminController],
  providers: [
    PrismaService, PassageService, CloudflareService, JournalService, JournalAdminService, PrixService, CommandesService, FacturationService, SyncService, LivraisonService, SocialService, ReservationService, AccesService, VeilleService, LitigesService, SuppressionService, VersionsService,
    { provide: APP_GUARD, useClass: LimiteGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_INTERCEPTOR, useClass: RobotsInterceptor },
    { provide: APP_INTERCEPTOR, useClass: VersionsInterceptor },
  ],
})
export class AppModule {}
