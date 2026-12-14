# GalsenEAT — API centrale

> **GalsenEAT** : copie d'ArtisanS (13/12/2026) adaptée aux vendeuses et vendeurs de nourriture au Sénégal
> (plats du jour, jus locaux, maad, fataya, dibi, douceurs). Portions au lieu des pointures/tailles, goûts au lieu des couleurs,
> menu du jour au lieu du stock. **Rien n'est déployé** : pas de dossier `.github`, domaine `galseneat-sn.com` provisoire.
>
> | Dépôt | Rôle | Port local |
> |---|---|---|
> | `galseneat-api` | API NestJS + Prisma (SQLite `prisma/dev.db`) | 3270 |
> | `galseneat` | Vitrine + PWA (`/app?demo=1`) | 4700 |
> | `galseneat-pro/site` | GalsenEAT Pro web | 4710 |
> | `galseneat-market/site` | GalsenEAT Market web | 4720 |
>
> Démarrage : `npm run start:dev` dans l'API, puis `node scripts/demo.mjs` (3 cuisines : Chez Adja Cuisine 770000101,
> Jus Bou Neex 780000202, Grillades Ndar Braise 760000303 ; cliente Awa 770000404 ; mot de passe `Demo2026!`),
> puis `npm start` dans chaque front. Logo et photos : `../galseneat-logo/` (photos Wikimedia Commons, crédits dans `CREDITS.md`).

NestJS 11 + Prisma : boutiques, employés et rôles, journal d'activité, synchronisation hors ligne (`SyncRecord`), photos, place de marché.
SQLite en développement, PostgreSQL en production. Port 3270, préfixe `/api`.

```bash
cp .env.example .env        # puis remplir JWT_SECRET
npm install
npx prisma db push          # crée prisma/dev.db
npm run start:dev           # http://127.0.0.1:3270/api
node scripts/demo.mjs       # 3 boutiques fictives (refusé hors localhost)
INSCRIPTIONS_PAR_HEURE=500 ECHECS_CONNEXION=500 npm run start:dev   # avant les deux essais suivants, qui créent beaucoup de comptes
npm run test:parcours       # parcours complet de bout en bout (VEILLE_MS=0)
node test/robots.mjs        # barrières contre les robots et passage d'un site à l'autre (lance sa propre API)
node test/securite.mjs      # essais d'attaque : chaque faille corrigée y est rejouée (API locale seulement)
```

**En production : PlanetHoster N0C**, https://api.galseneat-sn.com (Passenger Node 22, PostgreSQL). Un push sur `main` lance le parcours de tests sur une base neuve puis déploie (`.github/workflows/deploy.yml`) ; si un test échoue, rien ne part.
Première mise en place : `ssh -t galseneat bash galseneat-app/deploy/n0c/configurer-prod.sh` ; sauvegarde chaque nuit dans `~/galseneat-sauvegardes`, 14 jours.

Autre option, un VPS (Docker, Caddy, sauvegardes, APK) : [deploy/README.md](deploy/README.md).

## Règles commerciales

Tous les montants sont dans `src/facturation/` ; le reste du code ne fait que les appliquer.

- **Abonnement Pro, 2 500 F par mois**, payé d'avance pour 1 à 12 mois, sans renouvellement automatique. Sans lui, la synchronisation,
  l'équipe et les livraisons répondent 402 ; les données restent sur le téléphone et partent en ligne dès la reprise.
- **Interface web Pro** : réservée aux abonnés. Les sessions ouvertes avec `web: true` répondent 402 partout sauf `auth/moi`,
  `auth/deconnexion-partout` et `facturation` (pour payer) tant que l'abonnement n'est pas actif. Elles durent 7 jours.
- **Commission, 10 %** du total d'une commande Market, créée à la remise (boutique, client ou code du livreur), annulable avec un motif,
  à régler avant le 10 du mois suivant.
- **Paiements déclarés** par la boutique avec la référence Wave ou Orange Money, puis validés par l'administration.
- **Badges** : Pro (abonnement en cours), Vérifié (accordé à la main, gratuit), Top vendeur (20 commandes remises).
- **Équipe** : 5 membres actifs en plus du propriétaire (`Shop.teamLimit`, modifiable dans l'administration), rôles Gérant et Vendeur ;
  un vendeur peut recevoir les accès `stock` et `livraisons`.

## Livraisons (`src/livraison/`)

Un livreur (`Courier`) a son propre compte et travaille avec une ou plusieurs boutiques (`CourierLink`). Une mission (`Delivery`) suit
`assignee → acceptee → enroute → livree | echouee`, ou `refusee` / `annulee`. Le code à 4 chiffres n'est montré qu'au client. Seule la
dernière position est gardée, pendant une mission, et elle est effacée à la fin. `GET /suivi/:jeton` est public et s'arrête après 2 jours.

## Administration

L'écran est une application à part, dans le dépôt `galseneat-admin`, servie par Cloudflare et fermée par Cloudflare Access. Quand
`CF_ACCESS_EQUIPE` et `CF_ACCESS_AUD` sont réglés, toute route `/admin` exige en plus le laissez-passer signé par Cloudflare
(`src/core/cloudflare.service.ts`, contrôlé par `test/cloudflare.mjs`). Pour poser ou retirer ce verrou sur le serveur :

```bash
bash ~/galseneat-app/deploy/n0c/verrou-admin.sh            # ou --retirer
```

Le premier compte se crée sur le serveur, jamais par l'API :

```bash
node dist/admin/creer-admin
```

| Dépôt | Rôle |
|---|---|
| [galseneat](https://github.com/daffpro/galseneat) | site vitrine + ancienne PWA Angular |
| **galseneat-api** | cette API + le kit VPS |
| [galseneat-pro](https://github.com/daffpro/galseneat-pro) | appli métier Flutter (hors ligne, mode sans compte) + `site/` : interface web Angular des abonnés |
| [galseneat-market](https://github.com/daffpro/galseneat-market) | appli client Flutter + `site/` : site e-commerce Angular |
| galseneat-livreur | appli mobile Flutter des livreurs (missions, GPS, code de remise), sans version web |

## Mots de passe oubliés, alertes et commandes sans réponse

- `POST /acces/oubli` enregistre la demande ; l'administration crée un code (page « Mots de passe ») et l'envoie sur WhatsApp au numéro du compte ; `POST /acces/nouveau` change le mot de passe. Le code vaut 24 h, une seule fois, 5 essais.
- Les applis Android interrogent `GET /alertes` environ toutes les 15 minutes, même fermées, avec un jeton qui ne sert qu'à cela.
- Une commande sans réponse est relancée après 2 h et annulée après 48 h. La vérification part avec `/sante`, appelée par la tâche planifiée du serveur.

## Suppression de compte et problèmes

- `POST /boutique/supprimer` (propriétaire) et `POST /market/clients/supprimer`, avec le mot de passe. Refusé tant qu'une commande, une livraison, un problème ou une commission reste en cours. Les données sont effacées ; les commandes, commissions et paiements restent, sans nom ni numéro.
- `POST /market/commandes/:id/probleme` : le client signale, la boutique répond (`/problemes`), GalsenEAT tranche (`/admin/problemes`) et peut annuler la commission en même temps. Un problème par commande, jusqu'à 7 jours après la remise.

## Sauvegarde hors du serveur

`.github/workflows/sauvegarde.yml` copie chaque nuit la base (et les photos le dimanche) dans les *artifacts* GitHub, chiffrée avec le secret `SAUVEGARDE_CLE`, pendant 13 jours. Chaque passage restaure la copie dans une base neuve : un échec envoie un e-mail. Gardez la phrase secrète hors de GitHub, sans elle les copies sont illisibles.

Tout rétablir : télécharger l'artifact (Actions → Sauvegarde hors serveur), puis

```bash
gpg --output base.sql.gz --decrypt base_….sql.gz.gpg      # demande la phrase secrète
gunzip -c base.sql.gz | psql "postgresql://…"             # dans une base vide
gpg --output medias.tar.gz --decrypt medias_….tar.gz.gpg
tar xzf medias.tar.gz -C ~                                # recrée galseneat-medias
```

`.github/workflows/surveillance.yml` vérifie chaque heure l'API, les trois sites et leurs certificats. GitHub arrête les tâches planifiées d'un dépôt resté 60 jours sans activité : relancez-les alors depuis l'onglet Actions.

## Signature des applis Android

`deploy/cle-android.ps1` crée une fois la clé commune aux trois applis, dans `.galseneat` de votre dossier personnel. `deploy/construire-apk.sh https://api.galseneat-sn.com` construit ensuite les trois APK signés.

## Version minimale des applis

Les applis Android envoient `X-Appli: pro/1.2.0`. Dans l'administration (Réglages, Versions des applis) on indique pour chacune la dernière version publiée et, si l'ancienne ne marche plus, la version obligatoire. Rien n'est demandé tant que le lien de téléchargement est vide.

| Appli | Version conseillée | Version obligatoire |
| --- | --- | --- |
| Pro | rappel à l'accueil | l'API répond 426 : la caisse marche, les ventes attendent dans le téléphone et partent après la mise à jour |
| Market | rappel en haut du fil | écran de mise à jour, avec le site en secours |
| Livreur | rappel dans les missions | écran de mise à jour, jamais pendant une livraison |

Publier une version :

1. changer `version:` dans `pubspec.yaml` (`1.1.0+2` : le nombre après `+` augmente toujours) et `versionAppli` dans `version.dart` (un test vérifie qu'elles sont égales) ;
2. `sh deploy/construire-apk.sh https://api.galseneat-sn.com`, puis publier les APK ;
3. indiquer la version dans l'administration.

Pour un changement de l'API incompatible avec les anciennes applis : publier d'abord les applis, attendre, rendre la version obligatoire, puis déployer l'API.

## Retour arrière au déploiement

Le déploiement garde la version en service dans `dist.avant`, puis attend que `/api/sante` annonce le nouveau commit. Si elle ne répond pas en 3 minutes, l'ancienne est remise en place et GitHub envoie un e-mail.
