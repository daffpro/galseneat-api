#!/bin/bash
# Sauvegarde de la base et des photos sur N0C, conservée 14 jours au plus (cron posé par configurer-prod.sh).
set -eo pipefail
umask 077
DOSSIER="$HOME/galseneat-sauvegardes"; mkdir -p "$DOSSIER"
DATE=$(date +%Y-%m-%d_%H%M)
cd ~/galseneat-app
URL=$(sed -n 's/^DATABASE_URL="\(.*\)"$/\1/p' .env)
# SQL compressé : pg_restore n'existe pas sur N0C. Restaurer : gunzip -c base_….sql.gz | psql "$URL" (base vide)
pg_dump --no-owner --no-privileges --dbname="${URL%%\?*}" | gzip > "$DOSSIER/base_$DATE.sql.gz"
tar czf "$DOSSIER/medias_$DATE.tar.gz" -C "$HOME" galseneat-medias
find "$DOSSIER" -type f -mtime +13 -delete
echo "$(date) sauvegarde $DATE : $(du -sh "$DOSSIER/base_$DATE.sql.gz" | cut -f1) base"
