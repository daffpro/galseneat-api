#!/bin/bash
# Ferme l'administration derrière Cloudflare Access (ou retire ce verrou).
#   ssh -t galseneat bash galseneat-app/deploy/n0c/verrou-admin.sh
#   ssh -t galseneat bash galseneat-app/deploy/n0c/verrou-admin.sh --retirer
set -eo pipefail
cd ~/galseneat-app
source ~/nodevenv/galseneat-app/22/bin/activate
umask 077
SANTE=https://api.galseneat-sn.com/api/sante
ADMIN=https://api.galseneat-sn.com/api/admin/resume

ecrire() { # garde tout le reste de .env tel quel
  grep -v '^CF_ACCESS_' .env > .env.neuf || true
  [ -z "$1" ] || printf 'CF_ACCESS_EQUIPE="%s"\nCF_ACCESS_AUD="%s"\n' "$1" "$2" >> .env.neuf
  chmod 600 .env.neuf && mv .env.neuf .env
  mkdir -p tmp && touch tmp/restart.txt
}
attendre() { # code attendu sur l'administration sans laissez-passer
  for _ in $(seq 1 12); do
    sleep 5
    if curl -fsS -m 10 "$SANTE" >/dev/null 2>&1 && [ "$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$ADMIN")" = "$1" ]; then return 0; fi
  done
  return 1
}

if [ "$1" = "--retirer" ]; then
  ecrire ""
  attendre 401 && echo "Verrou retiré : seul le mot de passe protège l'administration." && exit 0
  echo "L'API ne répond pas comme prévu. Vérifier $SANTE"; exit 1
fi

read -rp "Adresse de l'équipe (exemple : https://galseneat.cloudflareaccess.com) : " equipe
equipe=$(printf '%s' "$equipe" | tr -d '[:space:]' | sed 's#/*$##')
case "$equipe" in https://*) ;; *) equipe="https://$equipe" ;; esac
[[ "$equipe" =~ ^https://[a-z0-9-]+\.cloudflareaccess\.com$ ]] || { echo "Adresse inattendue : $equipe"; exit 1; }
read -rp "Étiquette AUD de l'application : " aud
aud=$(printf '%s' "$aud" | tr -d '[:space:]')
[[ "$aud" =~ ^[0-9a-f]{64}$ ]] || { echo "L'étiquette AUD compte 64 caractères (chiffres et lettres a à f)."; exit 1; }
curl -fsS -m 15 "$equipe/cdn-cgi/access/certs" | grep -q '"keys"' || { echo "Cloudflare ne connaît pas cette équipe : $equipe"; exit 1; }

ecrire "$equipe" "$aud"
echo "Redémarrage…"
if attendre 403; then
  echo "C'est fermé : sans Cloudflare, l'administration répond « refusé »."
else
  ecrire ""
  echo "L'API n'a pas répondu comme prévu : le verrou a été retiré, rien n'a changé."; exit 1
fi
