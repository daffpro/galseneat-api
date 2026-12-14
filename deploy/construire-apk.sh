#!/usr/bin/env sh
# APK Android des trois applis, pointées sur l'API de production et signées avec votre clé.
# Usage : sh deploy/construire-apk.sh https://api.galseneat-sn.com
# Les clés se créent une fois : deploy/cle-android.ps1. Pour le Play Store : flutter build appbundle.
set -eu
API="${1:?Usage : construire-apk.sh https://api.mon-domaine}/api"
[ -f "$HOME/.galseneat/signature.properties" ] || { echo "Pas de clé de signature : lancez d'abord deploy/cle-android.ps1. Une appli signée avec la clé d'essai ne pourrait plus être mise à jour."; exit 1; }
RACINE="$(cd "$(dirname "$0")/.." && pwd)"   # dépôt galseneat-api
# Les applis sont dans leurs propres dépôts, clonés à côté ou indiqués par PRO_DIR / MARKET_DIR / LIVREUR_DIR.
dossier() { case "$1" in pro) echo "${PRO_DIR:-$RACINE/../galseneat-pro}" ;; market) echo "${MARKET_DIR:-$RACINE/../galseneat-market}" ;; livreur) echo "${LIVREUR_DIR:-$RACINE/../galseneat-livreur}" ;; esac; }
# Outils Android : ANDROID_HOME, sinon le dossier habituel sous Windows.
SDK="${ANDROID_HOME:-${LOCALAPPDATA:-}/Android/Sdk}"
VERIF="$(ls "$SDK"/build-tools/*/lib/apksigner.jar | tail -1)"
JAVA="${JAVA_HOME:-/c/Program Files/Android/Android Studio/jbr}/bin/java"
command -v cygpath >/dev/null && VERIF="$(cygpath -w "$VERIF")"
mkdir -p "$RACINE/deploy/apk"
for app in pro market livreur; do
  cd "$(dossier $app)" || { echo "Dépôt galseneat-$app introuvable à côté de galseneat-api"; exit 1; }
  flutter build apk --release --dart-define=API="$API"
  # Gradle peut garder un ancien processus qui ne connaît pas la clé : on lit la signature avant de livrer.
  "$JAVA" -jar "$VERIF" verify --print-certs build/app/outputs/flutter-apk/app-release.apk | grep -q "CN=GalsenEAT" || { echo "galseneat-$app n'est pas signée avec votre clé. Fermez Android Studio, lancez « gradlew --stop » puis recommencez."; exit 1; }
  cp build/app/outputs/flutter-apk/app-release.apk "$RACINE/deploy/apk/galseneat-$app.apk"
done
ls -lh "$RACINE/deploy/apk"
echo "Une fois les fichiers publiés, indiquez ces versions dans l'administration (Réglages, Versions des applis) :"
for app in pro market livreur; do echo "  $app $(sed -n 's/^version: *\([0-9.]*\).*/\1/p' "$(dossier $app)/pubspec.yaml")"; done
