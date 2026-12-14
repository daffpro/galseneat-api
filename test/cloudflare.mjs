// Verrou Cloudflare Access de l'administration : une fausse équipe Cloudflare signe les laissez-passer, l'API les contrôle.
// Lancer après `npm run build` : node test/cloudflare.mjs
import { spawn } from 'node:child_process';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';

const PORT = 3261, CERTS = 3262, EQUIPE = `http://127.0.0.1:${CERTS}`, AUD = 'a'.repeat(64);
const paire = (kid) => ({ kid, ...generateKeyPairSync('rsa', { modulusLength: 2048 }) });
const bonne = paire('k1'), suivante = paire('k2'), pirate = paire('k1');
let publiees = [bonne];
const certs = createServer((_, r) => r.end(JSON.stringify({ keys: publiees.map((p) => ({ ...p.publicKey.export({ format: 'jwk' }), kid: p.kid, alg: 'RS256', use: 'sig' })) }))).listen(CERTS, '127.0.0.1');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const passe = (p, charge = {}, tete = {}) => {
  const t = Math.floor(Date.now() / 1000);
  const s = `${b64({ alg: 'RS256', kid: p.kid, ...tete })}.${b64({ aud: [AUD], iss: EQUIPE, iat: t, nbf: t, exp: t + 600, email: 'essai@exemple.sn', ...charge })}`;
  return `${s}.${createSign('RSA-SHA256').update(s).sign(p.privateKey).toString('base64url')}`;
};
const lancer = (env) => spawn(process.execPath, ['dist/main'], { env: { JWT_SECRET: 'essai-local-sans-valeur-en-production', DATABASE_URL: 'file:./essai.db', ...process.env, VEILLE_MS: '0', PORT: String(PORT), ...env }, stdio: 'ignore' });
let ko = 0, n = 0;
const verif = (ok, nom) => (n++, ok || ko++, console.log(`  ${ok ? '✓' : '✗'} ${nom}`));
const appel = async (chemin, jeton, o = {}) => (await fetch(`http://127.0.0.1:${PORT}/api${chemin}`, { ...o, headers: { 'content-type': 'application/json', ...(jeton ? { 'cf-access-jwt-assertion': jeton } : {}) } })).status;

const boiteux = lancer({ CF_ACCESS_EQUIPE: EQUIPE, CF_ACCESS_AUD: '' });
verif((await new Promise((ok) => boiteux.on('exit', ok))) !== 0, 'un réglage à moitié rempli empêche le démarrage');

const api = lancer({ CF_ACCESS_EQUIPE: EQUIPE, CF_ACCESS_AUD: AUD });
try {
  for (let i = 0; i < 60; i++) if (await appel('/sante').catch(() => 0)) break; else await new Promise((r) => setTimeout(r, 500));
  verif((await appel('/sante')) === 200 && (await appel('/acces/applis')) === 200, 'le reste de l’API ne change pas');
  for (const c of ['/admin/resume', '/admin/acces', '/admin/problemes', '/admin/signalements', '/admin/versions', '/admin/tarifs', '/admin/journal']) verif((await appel(c)) === 403, `${c} sans laissez-passer : refusé`);
  const connexion = (j) => appel('/admin/connexion', j, { method: 'POST', body: JSON.stringify({ telephone: '700000009', motDePasse: 'x' }) });
  verif((await connexion()) === 403, 'la connexion aussi est fermée sans laissez-passer');
  verif((await connexion(passe(bonne))) === 401, 'avec un laissez-passer, on arrive au contrôle du mot de passe');
  const r = (j) => appel('/admin/resume', j);
  verif((await r(passe(bonne))) === 401, 'le laissez-passer ne remplace pas la session');
  verif((await r(passe(pirate))) === 403, 'signature d’une autre clé : refusée');
  verif((await r(passe(bonne, { aud: ['b'.repeat(64)] }))) === 403, 'laissez-passer d’une autre application : refusé');
  verif((await r(passe(bonne, { iss: 'https://autre.cloudflareaccess.com' }))) === 403, 'laissez-passer d’une autre équipe : refusé');
  verif((await r(passe(bonne, { exp: 1000 }))) === 403, 'laissez-passer périmé : refusé');
  verif((await r(passe(bonne, {}, { alg: 'none' }))) === 403 && (await r('a.b.c')) === 403 && (await r('x')) === 403, 'jeton sans signature ou illisible : refusé');
  publiees = [bonne, suivante];
  verif((await r(passe(suivante))) === 403, 'clé inconnue : pas de relecture en rafale');
  await new Promise((ok) => setTimeout(ok, 31_000));
  verif((await r(passe(suivante))) === 401, 'nouvelle clé de Cloudflare reconnue');
} finally {
  api.kill();
  certs.close();
}
console.log(`\n${n - ko} vérifications réussies, ${ko} en échec.`);
process.exit(ko ? 1 : 0);
