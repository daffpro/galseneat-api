#!/usr/bin/env sh
# Restaure une sauvegarde : sh restaurer.sh 2026-12-03_0300
# ATTENTION : remplace la base et les photos actuelles.
set -eu
cd "$(dirname "$0")"
DATE="${1:?Usage : restaurer.sh AAAA-MM-JJ_HHMM (voir sauvegardes/)}"
printf "Remplacer la base et les photos par la sauvegarde %s ? Tapez OUI : " "$DATE"; read r; [ "$r" = OUI ] || exit 1
docker compose stop api
docker compose exec -T db pg_restore -U galseneat -d galseneat --clean --if-exists < "sauvegardes/base_$DATE.dump"
docker compose run --rm -T --no-deps -u 0 --entrypoint "" -v "$(pwd)/sauvegardes:/sauvegardes" api \
  sh -c "rm -rf /data/medias/* && tar xzf /sauvegardes/medias_$DATE.tar.gz -C /data"
docker compose start api
echo "Restauré."
