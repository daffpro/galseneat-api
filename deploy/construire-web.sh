#!/usr/bin/env sh
# Sur le poste de dev : construit les deux applis Flutter web pointées sur l'API de production,
# puis les dépose dans deploy/web/ (à envoyer sur le VPS avec rsync/scp).
# Usage : sh deploy/construire-web.sh https://api.galseneat.sn
set -eu
API="${1:?Usage : construire-web.sh https://api.mon-domaine}/api"
RACINE="$(cd "$(dirname "$0")/.." && pwd)"   # dépôt galseneat-api
# Les applis sont dans leurs propres dépôts, clonés à côté (../galseneat-pro, ../galseneat-market) ou indiqués par PRO_DIR / MARKET_DIR.
dossier() { case "$1" in pro) echo "${PRO_DIR:-$RACINE/../galseneat-pro}" ;; market) echo "${MARKET_DIR:-$RACINE/../galseneat-market}" ;; esac; }
for app in pro market; do
  echo "== galseneat_$app"
  cd "$(dossier $app)" || { echo "Dépôt galseneat-$app introuvable : git clone https://github.com/daffpro/galseneat-$app.git à côté de galseneat-api"; exit 1; }
  flutter build web --release --dart-define=API="$API" --pwa-strategy=offline-first
  rm -rf "$RACINE/deploy/web/$app" && mkdir -p "$RACINE/deploy/web/$app"
  cp -r build/web/. "$RACINE/deploy/web/$app/"
done
echo "Prêt : rsync -av deploy/web/ vps:galseneat/deploy/web/"
