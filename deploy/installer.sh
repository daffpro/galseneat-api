#!/usr/bin/env sh
# Premier lancement (ou mise à jour) d'GalsenEAT sur le VPS. Idempotent : relancer après chaque `git pull`.
set -eu
cd "$(dirname "$0")"
command -v docker >/dev/null || { echo "Docker manquant : curl -fsSL https://get.docker.com | sh"; exit 1; }
[ -f .env ] || { cp .env.example .env; echo "deploy/.env créé : renseignez les domaines et l'e-mail, puis relancez."; exit 1; }

secret() { head -c 48 /dev/urandom | base64 | tr -d '\n/+=' | cut -c1-$1; }
remplir() { grep -q "^$1=..*" .env || { sed -i "s|^$1=.*|$1=$(secret $2)|" .env; echo "$1 généré"; }; }
remplir DB_PASSWORD 32
remplir JWT_SECRET 64
chmod 600 .env

for d in pro market; do
  [ -f "web/$d/index.html" ] || echo "⚠  web/$d est vide : lancez deploy/construire-web.sh sur le poste de dev puis copiez le dossier."
done

docker compose up -d --build
docker image prune -f >/dev/null
echo "Attente de l'API…"
for i in $(seq 1 40); do
  if docker compose exec -T api wget -qO- http://127.0.0.1:3270/api/sante >/dev/null 2>&1; then echo "API en ligne."; docker compose ps; exit 0; fi
  sleep 3
done
echo "L'API ne répond pas : docker compose logs api"; exit 1
