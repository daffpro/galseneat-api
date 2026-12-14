// Barrières contre les robots et passage d'un site à l'autre, sur une API lancée pour l'occasion derrière un faux proxy.
//   npm run build && DATABASE_URL="file:…" node test/robots.mjs   (base déjà créée)
import { PrismaClient } from '@prisma/client';
import { spawn } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';

const PORT = 3263;
const env = { JWT_SECRET: 'essai-local-sans-valeur-en-production', ...process.env, VEILLE_MS: '0', PORT: String(PORT), TRUST_PROXY: '1', INSCRIPTIONS_PAR_HEURE: '6', ECHECS_CONNEXION: '12', INSCRIPTIONS_TOTAL_HEURE: '40' };
const api = spawn(process.execPath, ['dist/main'], { env, stdio: 'ignore' });
const db = new PrismaClient();
let n = 0, ko = 0;
const verif = (ok, nom, detail = '') => (n++, ok || ko++, console.log(`  ${ok ? '✓' : '✗'} ${nom}${ok ? '' : ` ${JSON.stringify(detail)}`}`));
async function appel(chemin, { ip = '41.82.0.1', corps, jeton, m } = {}) {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${chemin}`, { method: m ?? (corps ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...(jeton ? { authorization: `Bearer ${jeton}` } : {}) }, body: corps && JSON.stringify(corps) });
  return { s: r.status, d: await r.json().catch(() => null) };
}
const tel = () => `77${String(randomInt(1e7)).padStart(7, '0')}`;
const boutique = (o) => ({ boutique: 'Essai Robots', telephone: tel(), motDePasse: 'Solide2026', ...o });
const client = (o) => ({ nom: 'Awa Essai', telephone: tel(), motDePasse: 'Client2026', ...o });
const reseau = (i) => `2001:db8:1:2:${(i + 1).toString(16)}::${i + 7}`; // adresses différentes, même réseau

try {
  for (let i = 0; i < 60; i++) if ((await appel('/sante').catch(() => ({}))).s === 200) break; else await new Promise((r) => setTimeout(r, 500));

  console.log('Inscription courte et passage');
  const b = boutique(), ins = await appel('/auth/inscription', { corps: b });
  verif(ins.s === 201 && ins.d.employe.nom === 'Essai Robots', 'boutique créée avec trois informations', ins);
  const p = await appel('/auth/passage', { jeton: ins.d.jeton, m: 'POST' });
  verif(p.s === 201 && p.d.code.length === 32, 'un code de passage est donné', p);
  verif(!(await db.passage.findFirst({ where: { id: p.d.code } })) && (await db.passage.count({ where: { accountId: ins.d.employe.id } })) === 1, 'la base ne garde que son empreinte');
  verif((await appel('/market/clients/passage/ouvrir', { corps: { code: p.d.code } })).s === 401, 'un code de boutique n’ouvre pas un compte client');
  const deux = await Promise.all([1, 2, 3].map(() => appel('/auth/passage/ouvrir', { corps: { code: p.d.code, appareil: randomUUID() } })));
  verif(deux.filter((r) => r.s === 200).length === 1, 'ouvert trois fois au même instant : une seule réussit', deux.map((r) => r.s));
  const ouvert = deux.find((r) => r.s === 200);
  verif(ouvert?.d.boutique.id === ins.d.boutique.id && (await appel('/auth/moi', { jeton: ouvert.d.jeton })).s === 200, 'on arrive dans la bonne boutique');
  verif((await appel('/auth/passage/ouvrir', { corps: { code: p.d.code } })).s === 401, 'un code déjà utilisé est refusé');
  const vieux = await appel('/auth/passage', { jeton: ins.d.jeton, m: 'POST' });
  await db.passage.updateMany({ where: { accountId: ins.d.employe.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  verif((await appel('/auth/passage/ouvrir', { corps: { code: vieux.d.code } })).s === 401, 'un code périmé est refusé');
  verif((await appel('/auth/passage', { m: 'POST' })).s === 401, 'pas de passage sans être connecté');
  const c = await appel('/market/clients/inscription', { ip: '41.82.0.2', corps: client() });
  const pc = await appel('/market/clients/passage', { jeton: c.d.jeton, m: 'POST' });
  const oc = await appel('/market/clients/passage/ouvrir', { corps: { code: pc.d.code } });
  verif(oc.s === 200 && oc.d.client.id === c.d.client.id, 'même chose pour un client du Market', oc);

  console.log('Robots');
  verif((await appel('/auth/inscription', { ip: '41.82.0.3', corps: boutique({ relais: 'http://pub' }) })).s === 400, 'la case piège remplie : refusé');
  verif((await appel('/market/clients/inscription', { ip: '41.82.0.3', corps: client({ relais: 'x' }) })).s === 400, 'case piège : client du Market refusé aussi');
  verif((await appel('/acces/oubli', { ip: '41.82.0.3', corps: { type: 'client', telephone: '770000000', relais: 'x' } })).s === 400, 'case piège : demande de code refusée');
  verif((await appel('/acces/oubli', { ip: '41.82.0.4', corps: { type: 'client', telephone: '770000000' } })).s < 300, 'demande de code normale acceptée');
  let r = [];
  for (let i = 0; i < 8; i++) r.push((await appel('/auth/inscription', { ip: reseau(i), corps: boutique() })).s);
  verif(r.filter((s) => s === 201).length <= 6 && r.at(-1) === 429, 'changer d’adresse dans le même réseau IPv6 ne sert à rien', r);
  // Les limites par minute sont par route : le plafond par heure, lui, réunit boutiques, clients et livreurs.
  r = [];
  for (let i = 0; i < 4; i++) r.push((await appel('/auth/inscription', { ip: '41.83.0.1', corps: boutique() })).s);
  for (let i = 0; i < 4; i++) r.push((await appel('/market/clients/inscription', { ip: '41.83.0.1', corps: client() })).s);
  verif(r.filter((s) => s === 201).length === 6, 'six comptes au plus par heure et par adresse, tous types confondus', r);
  verif((await appel('/auth/inscription', { ip: '41.83.0.2', corps: boutique() })).s === 201, 'les autres adresses ne sont pas touchées');
  const bon = { telephone: b.telephone, motDePasse: b.motDePasse };
  r = [];
  for (let i = 0; i < 9; i++) r.push((await appel('/auth/connexion', { ip: '41.84.0.1', corps: { telephone: tel(), motDePasse: 'Faux2026x' } })).s);
  for (let i = 0; i < 5; i++) r.push((await appel('/market/clients/connexion', { ip: '41.84.0.1', corps: { telephone: tel(), motDePasse: 'Faux2026x' } })).s);
  verif(r.filter((s) => s === 401).length === 12 && r.at(-1) === 429, 'un mot de passe essayé sur beaucoup de numéros : arrêté', r);
  verif((await appel('/livreurs/connexion', { ip: '41.84.0.1', corps: { telephone: tel(), motDePasse: 'Faux2026x' } })).s === 429, 'l’arrêt vaut pour toutes les connexions');
  verif((await appel('/auth/connexion', { ip: '41.84.0.2', corps: bon })).s === 200, 'le vrai propriétaire entre toujours, depuis son adresse');
  r = [];
  for (let i = 0; i < 9; i++) r.push((await appel('/auth/connexion', { ip: '41.84.0.3', corps: bon })).s);
  verif(r.every((s) => s === 200), 'les connexions réussies ne sont pas comptées', r);

  console.log('Rafale');
  const t = Date.now();
  const rafale = Promise.all(Array.from({ length: 200 }, (_, i) => appel('/auth/inscription', { ip: `41.90.${i}.1`, corps: boutique() })));
  await new Promise((ok) => setTimeout(ok, 300));
  const t2 = Date.now(), sante = await appel('/market/accueil', { ip: '41.91.0.1' }), attente = Date.now() - t2;
  verif(sante.s === 200 && attente < 5000, `pendant 200 inscriptions d’un coup, le Market répond (${attente} ms)`, sante.s);
  r = (await rafale).map((x) => x.s);
  verif(r.every((s) => [201, 429, 503].includes(s)) && r.filter((s) => s === 201).length <= 40, `plafond de la plateforme tenu : ${r.filter((s) => s === 201).length} créées en ${Date.now() - t} ms`, [...new Set(r)]);
  verif((await appel('/auth/connexion', { ip: '41.91.0.2', corps: bon })).s === 200, 'et on se connecte encore');
} finally {
  api.kill();
  await db.$disconnect();
}
console.log(`\n${n - ko} vérifications réussies, ${ko} en échec.`);
process.exit(ko ? 1 : 0);
