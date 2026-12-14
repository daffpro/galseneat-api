#!/usr/bin/env sh
# Sauvegarde base + photos, conservée 14 jours. Cron conseillé (tous les jours à 3 h) :
#   0 3 * * * /root/galseneat/deploy/sauvegarder.sh >> /var/log/galseneat-sauvegarde.log 2>&1
set -eu
cd "$(dirname "$0")"
DOSSIER=sauvegardes; mkdir -p "$DOSSIER"; chmod 700 "$DOSSIER"
DATE=$(date +%Y-%m-%d_%H%M)
docker compose exec -T db pg_dump -U galseneat -d galseneat --format=custom > "$DOSSIER/base_$DATE.dump"
docker compose run --rm -T --no-deps -u 0 --entrypoint "" -v "$(pwd)/$DOSSIER:/sauvegardes" api \
  tar czf "/sauvegardes/medias_$DATE.tar.gz" -C /data medias
find "$DOSSIER" -type f -mtime +14 -delete
echo "$(date) sauvegarde $DATE : $(du -sh "$DOSSIER/base_$DATE.dump" | cut -f1) base, $(du -sh "$DOSSIER/medias_$DATE.tar.gz" | cut -f1) photos"
# Copie hors du VPS fortement conseillée (rclone vers un stockage objet, ou rsync vers une autre machine).
