#!/bin/bash
# À lancer une fois sur le serveur N0C : écrit .env, crée les tables et démarre l'API.
#   ssh -t galseneat bash galseneat-app/deploy/n0c/configurer-prod.sh
set -eo pipefail
cd ~/galseneat-app
source ~/nodevenv/galseneat-app/22/bin/activate
umask 077

read -rp "Nom de la base PostgreSQL : " base
read -rp "Utilisateur de la base : " utilisateur
read -rsp "Mot de passe de la base (rien ne s'affiche) : " motdepasse; echo
export base utilisateur motdepasse
url=$(node -e 'const e=encodeURIComponent,v=process.env;console.log(`postgresql://${e(v.utilisateur.trim())}:${e(v.motdepasse)}@localhost:5432/${e(v.base.trim())}?schema=public&connection_limit=5`)')

touch .env
definir() { # remplace ou ajoute une variable, sans l'afficher
  CLE="$1" VALEUR="$2" node -e 'const fs=require("fs"),{CLE,VALEUR}=process.env;const l=fs.readFileSync(".env","utf8").split("\n").filter(x=>x&&!x.startsWith(CLE+"="));l.push(CLE+"=\""+VALEUR+"\"");fs.writeFileSync(".env",l.join("\n")+"\n",{mode:0o600})'
}
definir DATABASE_URL "$url"
grep -q '^JWT_SECRET=' .env || definir JWT_SECRET "$(openssl rand -hex 48)"
definir PUBLIC_URL "https://api.galseneat-sn.com"
definir CORS_ORIGIN "https://galseneat-sn.com,https://pro.galseneat-sn.com,https://market.galseneat-sn.com"
definir MEDIA_DIR "$HOME/galseneat-medias"
definir TRUST_PROXY 1
chmod 600 .env
mkdir -p "$HOME/galseneat-medias"

# Refuse toute modification destructive du schéma (jamais de --accept-data-loss ici).
npx prisma db push --schema prisma/postgres/schema.prisma --skip-generate
mkdir -p tmp && touch tmp/restart.txt

# Sauvegarde chaque nuit, et réveil toutes les 5 min (Passenger endort l'API sans visite).
actuel=$(crontab -l 2>/dev/null | grep -v 'galseneat' || true)
{ [ -z "$actuel" ] || echo "$actuel"
  echo '*/5 * * * * curl -fsS -m 20 -o /dev/null https://api.galseneat-sn.com/api/sante'
  echo '0 3 * * * bash $HOME/galseneat-app/deploy/n0c/sauvegarder.sh >> $HOME/galseneat-sauvegardes.log 2>&1'
} | crontab -
echo "Terminé. Vérifier : https://api.galseneat-sn.com/api/sante"
