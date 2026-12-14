# Mise en production d'GalsenEAT sur un VPS (Docker)

Un seul VPS fait tourner les quatre pièces :

| Service | Rôle | Exposé |
|---|---|---|
| `db` | PostgreSQL 17 (boutiques, employés, journal, synchro, place de marché) | non, réseau interne uniquement |
| `api` | API NestJS (`/api`), photos dans le volume `medias` | non, derrière Caddy |
| `caddy` | HTTPS automatique (Let's Encrypt), en-têtes de sécurité, compression | 80 / 443 |
| `web/pro`, `web/market` | Builds Flutter web des deux applis, servis par Caddy | via Caddy |

Seul le dépôt `galseneat-api` va sur le VPS (les builds web y sont copiés). Le site vitrine Angular (dépôt `galseneat`) reste sur Vercel (galseneat-jet.vercel.app) : ajoutez son adresse à `CORS_EXTRA`.

## 1. Préparer le VPS (une fois)

- Ubuntu 24.04, 2 Go de RAM minimum (4 Go conseillés), 40 Go de disque.
- DNS : trois enregistrements **A** vers l'IP du VPS — `api.`, `pro.`, `market.` (Caddy ne peut pas obtenir les certificats sans eux).
- Pare-feu : seuls 22, 80 et 443 ouverts (`ufw allow OpenSSH && ufw allow 80,443/tcp && ufw allow 443/udp && ufw enable`).
- Docker : `curl -fsSL https://get.docker.com | sh`.

## 2. Construire les applis web (sur le poste de dev)

Les applis sont dans leurs propres dépôts, clonés à côté de celui-ci :

```sh
git clone https://github.com/daffpro/galseneat-pro.git
git clone https://github.com/daffpro/galseneat-market.git
```

(ou indiquez leur dossier avec `PRO_DIR=… MARKET_DIR=…`). Puis, depuis `galseneat-api` :

```sh
sh deploy/construire-web.sh https://api.galseneat.sn
rsync -av deploy/web/ root@VPS:galseneat/deploy/web/
```

L'URL de l'API est figée dans les builds (`--dart-define=API=…`) : reconstruire si le domaine change.

## 3. Lancer

```sh
git clone https://github.com/daffpro/galseneat-api.git galseneat && cd galseneat
sh deploy/installer.sh      # crée deploy/.env : remplir domaines + e-mail
nano deploy/.env
sh deploy/installer.sh      # génère DB_PASSWORD et JWT_SECRET, construit, démarre, attend l'API
```

Mise à jour : `git pull && sh deploy/installer.sh` (le schéma est appliqué au démarrage de l'API, sans perte de données ; une modification destructive est refusée par Prisma).

Aucune donnée de démonstration en production : `api/scripts/demo.mjs` refuse toute API qui n'est pas locale. La première boutique se crée depuis l'appli Pro (« Créer ma boutique »).

## 4. Applis Android

```sh
sh deploy/construire-apk.sh https://api.galseneat.sn   # → deploy/apk/galseneat-pro.apk, galseneat-market.apk
```

Pour le Play Store : créer une clé de signature (`keytool`), la référencer dans `android/key.properties`, puis `flutter build appbundle`. Les builds de debug acceptent le HTTP en clair ; la release, non (HTTPS uniquement).

## 5. Sauvegardes

```sh
crontab -e
0 3 * * * /root/galseneat/deploy/sauvegarder.sh >> /var/log/galseneat-sauvegarde.log 2>&1
```

Base (`pg_dump` format custom) + photos, 14 jours gardés dans `deploy/sauvegardes/`. Copiez-les hors du VPS (rclone vers un stockage objet). Restauration : `sh deploy/restaurer.sh AAAA-MM-JJ_HHMM`.

## Sécurité en place

- Base jamais exposée, mot de passe et secret JWT générés aléatoirement (`.env` en 600, hors git).
- API sous utilisateur non root, `tini`, healthcheck ; Caddy : HSTS, nosniff, Referrer-Policy, corps limité à 10 Mo.
- API : helmet, CORS sur liste blanche, limite de tentatives (adresse réelle via `TRUST_PROXY`), bcrypt, jetons révocables (déconnexion partout), journal de toutes les actions sensibles.

## Commandes utiles

```sh
cd deploy
docker compose ps
docker compose logs -f api
docker compose exec db psql -U galseneat
docker compose restart api
```

> Piège : `npm run build:prod` régénère le client Prisma pour PostgreSQL. Il est fait pour l'image Docker ; si vous le lancez sur le poste de dev, faites ensuite `cd api && npx prisma generate` pour revenir au client SQLite.
