// Essais d'attaque contre une API locale, avec des comptes d'exemple créés pour l'occasion.
//   DATABASE_URL="file:…" node test/securite.mjs   (API déjà démarrée sur cette base)
// Chaque ligne « ok » veut dire que l'attaque a échoué.
import { PrismaClient } from '@prisma/client';
import { randomInt, randomUUID } from 'node:crypto';

const API = process.env.API ?? 'http://127.0.0.1:3270/api';
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(API)) throw new Error('Ces essais ne se lancent que sur une API locale');
const db = new PrismaClient();
let ok = 0;
const echecs = [];
const verif = (bon, quoi, detail = '') => {
  if (bon) ok++;
  else echecs.push(quoi);
  console.log(`${bon ? 'ok   ' : 'FAILLE'} ${quoi}${bon ? '' : ` ${detail}`}`);
};
async function appel(chemin, { jeton, corps, m, form, entetes } = {}) {
  const r = await fetch(API + chemin, {
    method: m ?? (corps || form ? 'POST' : 'GET'),
    headers: { ...(form ? {} : { 'content-type': 'application/json' }), ...(jeton ? { authorization: `Bearer ${jeton}` } : {}), ...entetes },
    body: form ?? (corps ? JSON.stringify(corps) : undefined),
  });
  const t = await r.text();
  let d = t;
  try { d = JSON.parse(t); } catch {}
  return { s: r.status, d };
}
const tel = () => `77${String(randomInt(1e7)).padStart(7, '0')}`;
const iso = (ms = 0) => new Date(Date.now() + ms).toISOString();
const MDP = 'Solide2026';
const jour = (n) => new Date(Date.now() + n * 864e5);
const pousser = (jeton, changements) => appel('/sync/push', { jeton, corps: { changements: changements.map((c) => ({ modifieLe: iso(), ...c })), garde: true } });

async function boutique(nom, abonnee = true) {
  const telephone = tel();
  const r = await appel('/auth/inscription', { corps: { boutique: nom, nom: 'Awa Essai', telephone, motDePasse: MDP, pin: '2580', appareil: randomUUID() } });
  if (r.s !== 201) throw new Error(`Inscription refusée : ${JSON.stringify(r)}`);
  const id = r.d.boutique.id;
  if (abonnee) await db.shop.update({ where: { id }, data: { subscriptionUntil: jour(30), plan: 3 } });
  await appel('/boutique', { jeton: r.d.jeton, m: 'PATCH', corps: { marketEnabled: true, city: 'Dakar', address: 'HLM' } });
  return { id, jeton: r.d.jeton, telephone, code: r.d.boutique.code, slug: r.d.boutique.slug, moi: r.d.employe.id };
}
async function article(b, { prix = 10000, qte = 20, ...p } = {}, v = {}) {
  const id = randomUUID(), variante = randomUUID();
  const r = await pousser(b.jeton, [
    { table: 'products', id, donnees: { name: 'Sac essai', price: prix, active: 1, published: 1, ...p } },
    { table: 'variants', id: variante, donnees: { product_id: id, size: 'M', color: 'Noir', ...v } },
    { table: 'stock_moves', id: randomUUID(), donnees: { variant_id: variante, qty: qte, kind: 'ajustement' } },
  ]);
  return { id, variante, r };
}
async function client(nom = 'Mariama Ba') {
  const telephone = tel();
  const r = await appel('/market/clients/inscription', { corps: { nom, telephone, motDePasse: 'Client2026', adresse: 'Mermoz' } });
  if (r.s !== 201) throw new Error(`Client refusé : ${JSON.stringify(r)}`);
  return { id: r.d.client.id, jeton: r.d.jeton, telephone };
}
const commander = (c, a, plus = {}) => appel('/market/commandes', { jeton: c.jeton, corps: { lignes: [{ produit: a.id, variante: a.variante, qte: 1 }], remise: 'retrait', ...plus } });

const A = await boutique('Boutique Victime'), B = await boutique('Boutique Pirate');
const c1 = await client(), c2 = await client('Modou Fall');
const artA = await article(A), artB = await article(B);

console.log('\n── Une boutique contre une autre');
{
  await pousser(B.jeton, [{ table: 'products', id: artA.id, donnees: { name: 'Volé', price: 1, active: 1, published: 1 }, modifieLe: iso(1000) }]);
  const p = await db.marketProduct.findUnique({ where: { id: artA.id } });
  verif(p?.shopId === A.id && p.name === 'Sac essai', 'reprendre l’article d’une autre boutique en vitrine', `→ l’article appartient maintenant à ${p?.shopId === B.id ? 'la boutique pirate' : '?'}`);
  await pousser(B.jeton, [{ table: 'products', id: artA.id, donnees: { name: 'x' }, supprime: true, modifieLe: iso(2000) }]);
  verif(await db.marketProduct.count({ where: { id: artA.id, shopId: A.id } }), 'effacer l’article d’une autre boutique');
  const cmd = (await commander(c1, artA)).d.commandes?.[0];
  if (cmd) {
    await pousser(B.jeton, [{ table: 'orders', id: cmd.id, donnees: { source: 'market', status: 'annulee', number: 'X' } }]);
    verif((await db.marketOrder.findUnique({ where: { id: cmd.id } })).status === 'recue', 'annuler la commande d’une autre boutique');
    verif((await appel(`/market/commandes/${cmd.id}`, { jeton: c2.jeton })).s === 404, 'lire la commande d’un autre client');
    verif((await appel(`/market/commandes/${cmd.id}/annuler`, { jeton: c2.jeton, m: 'POST' })).s === 404, 'annuler la commande d’un autre client');
    verif((await appel(`/market/commandes/${cmd.id}/recue`, { jeton: c2.jeton, m: 'POST' })).s === 404, 'confirmer la commande d’un autre client');
    verif((await appel(`/market/commandes/${cmd.id}/probleme`, { jeton: c2.jeton, corps: { motif: 'autre', texte: 'essai essai' } })).s === 404, 'signaler un problème sur la commande d’un autre');
    verif((await appel(`/market/commandes/${cmd.id}/avis`, { jeton: c2.jeton, corps: { produit: artA.id, note: 1 } })).s === 404, 'noter la commande d’un autre');
  } else verif(false, 'commander chez la boutique victime', 'la commande a échoué');
  verif((await appel(`/employes/${A.moi}`, { jeton: B.jeton, m: 'PATCH', corps: { pin: '1379' } })).s === 404, 'changer le PIN d’un membre d’une autre boutique');
  const pull = await appel('/sync/pull?depuis=0', { jeton: B.jeton });
  verif(!JSON.stringify(pull.d).includes(artA.variante), 'lire les données d’une autre boutique');
  const post = await db.post.create({ data: { shopId: A.id, text: 'à moi', photos: '[]' } });
  verif((await appel(`/publications/${post.id}`, { jeton: B.jeton, m: 'DELETE' })).s === 403, 'retirer la publication d’une autre boutique');
  verif((await appel(`/publications/${post.id}/commentaires`, { jeton: B.jeton })).s === 403, 'lire les commentaires masqués d’une autre boutique');
}

console.log('\n── Rôles et jetons');
{
  const t = tel();
  await appel('/employes', { jeton: A.jeton, corps: { nom: 'Vendeur Un', telephone: t, role: 'VENDEUR', pin: '7391' } });
  const v = (await appel('/auth/employe', { corps: { codeBoutique: A.code, telephone: t, pin: '7391', appareil: randomUUID() } })).d.jeton;
  for (const [quoi, ch, o] of [
    ['voir l’équipe', '/employes', {}], ['ajouter un membre', '/employes', { corps: { nom: 'Pirate', telephone: tel(), role: 'GERANT', pin: '7391' } }],
    ['voir la facturation', '/facturation', {}], ['lire le journal', '/journal', {}], ['modifier la boutique', '/boutique', { m: 'PATCH', corps: { name: 'Piraté' } }],
    ['supprimer la boutique', '/boutique/supprimer', { corps: { motDePasse: MDP } }], ['ouvrir les livraisons', '/livraisons', {}],
  ]) verif((await appel(ch, { jeton: v, ...o })).s === 403, `vendeur : ${quoi}`);
  const vid = randomUUID();
  const r = await pousser(v, [
    { table: 'products', id: artA.id, donnees: { name: 'Baissé', price: 5 }, modifieLe: iso(5000) }, { table: 'expenses', id: randomUUID(), donnees: { amount: 5 } },
    { table: 'stock_moves', id: randomUUID(), donnees: { variant_id: artA.variante, qty: -3, kind: 'ajustement' } },
    { table: 'stock_moves', id: vid, donnees: { variant_id: artA.variante, qty: 50, kind: 'vente' } },
    { table: 'stock_moves', id: randomUUID(), donnees: { variant_id: artA.variante, qty: -50, kind: 'retour' } },
  ]);
  verif(r.d.refuses?.filter((x) => x.id !== vid).length >= 3, 'vendeur : prix, dépenses et ajustement de stock');
  verif(r.d.refuses?.length === 5, 'vendeur : gonfler le stock avec une fausse « vente »', `→ ${r.d.refuses?.length} refus sur 5`);
  verif((await appel('/sync/pull?depuis=0', { jeton: c1.jeton })).s === 403, 'jeton client sur les routes boutique');
  verif((await appel('/market/commandes', { jeton: A.jeton })).s === 403, 'jeton boutique sur les routes client');
  verif([401, 403].includes((await appel('/admin/resume', { jeton: A.jeton })).s), 'jeton boutique sur l’administration');
  const alg = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ t: 'staff', sub: A.moi, shop: A.id, role: 'PROPRIETAIRE', v: 0 })).toString('base64url')}.`;
  verif((await appel('/boutique', { jeton: alg })).s === 401, 'jeton sans signature');
  const [h, p, s] = B.jeton.split('.');
  const faux = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url')), sub: A.moi, shop: A.id })).toString('base64url');
  verif((await appel('/boutique', { jeton: `${h}.${faux}.${s}` })).s === 401, 'jeton modifié');
  const al = (await appel('/alertes/boutique', { jeton: A.jeton, m: 'POST' })).d.jeton;
  verif([401, 403].includes((await appel('/boutique', { jeton: al })).s), 'jeton d’alerte utilisé comme session');
}

console.log('\n── Prix, commandes et commissions');
{
  const neg = await article(B, { prix: 10000 }, { price: -500000 });
  const total = (await commander(c2, neg)).d.commandes?.[0]?.total ?? 0;
  verif(total >= 0, 'prix négatif pour effacer ses commissions', `→ commande de ${total} F acceptée`);
  const enorme = await article(B, { prix: 9e15 });
  verif(enorme.r.s === 200, 'prix démesuré qui bloque la synchronisation', `→ erreur ${enorme.r.s}`);
  const rare = await article(B, { qte: 2 });
  const l = { produit: rare.id, variante: rare.variante, qte: 2 };
  verif((await appel('/market/commandes', { jeton: c2.jeton, corps: { lignes: [l, l, l], remise: 'retrait' } })).s === 400, 'commander plus que le stock en répétant la ligne');
  verif((await appel('/market/commandes', { jeton: c2.jeton, corps: { lignes: [{ ...l, qte: -5 }], remise: 'retrait' } })).s === 400, 'quantité négative');
  verif((await appel('/market/commandes', { jeton: c2.jeton, corps: { lignes: [{ ...l, qte: 1, prix: 1 }], remise: 'retrait', total: 1 } })).s === 409, 'prix choisi par le client');

  // Prix fixé par l'administration, écart payé par GalsenEAT : la boutique gonfle ensuite le sien.
  const sub = await article(B, { prix: 10000 });
  await db.marketProduct.update({ where: { id: sub.id }, data: { adminPrice: 8000, adminPriceCovered: true, ...('adminPriceRef' in (await db.marketProduct.findUnique({ where: { id: sub.id } })) ? { adminPriceRef: 10000 } : {}) } });
  await pousser(B.jeton, [{ table: 'products', id: sub.id, donnees: { price: 900000 }, modifieLe: iso(3000) }]);
  const cs = (await commander(c2, sub)).d.commandes?.[0];
  const part = cs && (await db.marketOrder.findUnique({ where: { id: cs.id } })).platformShare;
  verif(part <= 2000, 'gonfler son prix pour toucher la compensation d’GalsenEAT', `→ ${part} F mis à la charge d’GalsenEAT au lieu de 2 000`);

  // Un code limité ne doit pas retrouver des utilisations par une double annulation.
  const code = `SEC${randomInt(1e6)}`;
  const promo = await db.promotion.create({ data: { name: 'Essai', kind: 'code', code, percent: 10, scope: 'tout', target: '', paidBy: 'boutique', startsAt: jour(-1), endsAt: jour(1), uses: 5, maxUses: 10, banner: false } });
  await new Promise((r) => setTimeout(r, 11_000)); // cache des promotions
  const deux = await appel('/market/commandes', { jeton: c1.jeton, corps: { lignes: [{ produit: artB.id, variante: artB.variante, qte: 1 }, { produit: rare.id, variante: rare.variante, qte: 1 }, ...((await db.marketProduct.findUnique({ where: { id: artA.id } }))?.shopId === A.id ? [{ produit: artA.id, variante: artA.variante, qte: 1 }] : [])], remise: 'retrait', code } });
  for (const c of deux.d.commandes ?? []) await Promise.all([1, 2].map(() => appel(`/market/commandes/${c.id}/annuler`, { jeton: c1.jeton, m: 'POST' })));
  const uses = (await db.promotion.findUnique({ where: { id: promo.id } })).uses;
  verif(deux.s === 201 && uses === 5, 'récupérer des utilisations d’un code en annulant', `→ ${uses} au lieu de 5 (commande ${deux.s})`);
  await db.promotion.update({ where: { id: promo.id }, data: { active: false } });
}

console.log('\n── Ce que les clients reçoivent');
{
  const piege = await article(B, { photo_url: 'https://pirate.example/espion.png', name: { a: 1 }, brand: { b: 2 }, description: 'x'.repeat(9000) }, { size: { x: 1 }, color: ['a'] });
  const p = await db.marketProduct.findUnique({ where: { id: piege.id } });
  verif(piege.r.s === 200, 'fiche mal formée qui bloque la synchronisation', `→ erreur ${piege.r.s}`);
  verif(!p?.photoUrl?.includes('pirate.example'), 'photo hébergée ailleurs, qui piste les clients');
  const vs = JSON.parse(p?.variants ?? '[{"size":{}}]');
  verif(vs.every((v) => typeof v.size === 'string' && typeof v.color === 'string'), 'taille mal formée, qui bloque l’accueil des applis');
  await appel('/boutique', { jeton: B.jeton, m: 'PATCH', corps: { logoUrl: 'https://pirate.example/logo.png' } });
  verif(!(await db.shop.findUnique({ where: { id: B.id } })).logoUrl?.includes('pirate'), 'logo hébergé ailleurs');
  const f = (octets, nom) => { const x = new FormData(); x.append('fichier', new Blob([octets]), nom); return x; };
  verif((await appel('/medias', { jeton: B.jeton, form: f('<svg onload=alert(1)>', 'a.svg') })).s === 400, 'envoyer un SVG piégé');
  verif((await appel('/medias', { jeton: B.jeton, form: f('<script>alert(1)</script>', 'a.jpg') })).s === 400, 'envoyer une page web déguisée en photo');
  verif((await appel('/medias', { form: f('x', 'a.jpg') })).s === 401, 'envoyer sans compte');
  for (const x of ['..%2f..%2f.env', '%2e%2e%2f%2e%2e%2fprisma%2fschema.prisma']) verif([400, 404].includes((await appel(`/medias/${x}`)).s), `sortir du dossier des photos (${x})`);
  verif((await appel('/market/produits?q=a&q=b&genre=x&genre=y')).s < 500, 'recherche mal formée');
}

console.log('\n── Deviner un mot de passe, un PIN ou un code');
{
  // Les essais simultanés doivent être comptés un par un.
  const cible = await client('Cible Essai');
  await Promise.all(Array.from({ length: 10 }, (_, i) => appel('/market/clients/connexion', { corps: { telephone: cible.telephone, motDePasse: `Faux${i}000` } })));
  const c = await db.customer.findUnique({ where: { id: cible.id } });
  verif(c.lockedUntil > new Date(), 'dix mots de passe essayés en même temps', `→ comptés comme ${c.failedLogins} essai(s), compte non bloqué`);

  // Une boutique pirate inscrit le numéro de sa victime dans son équipe : la victime doit toujours pouvoir se connecter.
  await appel('/employes', { jeton: B.jeton, corps: { nom: 'Victime', telephone: A.telephone, role: 'GERANT', pin: '7391', motDePasse: 'Pirate2026' } });
  await db.employee.updateMany({ where: { shopId: A.id, role: 'PROPRIETAIRE' }, data: { name: 'Awa Essai ' } });
  const r = await db.employee.findMany({ where: { phone: A.telephone, active: true } });
  if (r[0]?.shopId === A.id) await db.$executeRawUnsafe(`UPDATE Employee SET rowid = (SELECT MAX(rowid) + 1 FROM Employee) WHERE id = '${A.moi}'`).catch(() => undefined);
  await new Promise((x) => setTimeout(x, 1000));
  const co = await appel('/auth/connexion', { corps: { telephone: A.telephone, motDePasse: MDP } });
  verif(co.s === 200 && co.d.boutique?.id === A.id, 'bloquer la connexion d’un propriétaire en inscrivant son numéro ailleurs', `→ ${co.s} ${co.d.message ?? ''}`);

  // Code de remise à 4 chiffres, essayé en rafale par le livreur.
  const tl = tel();
  const liv = (await appel('/livreurs/inscription', { corps: { nom: 'Ibou Livreur', telephone: tl, motDePasse: 'Livreur2026', vehicule: 'moto' } })).d;
  const inv = (await appel('/livraisons/livreurs', { jeton: B.jeton, corps: { nom: 'Ibou', telephone: tl } })).d;
  await appel('/livreurs/boutiques', { jeton: liv.jeton, corps: { code: inv.code } });
  const cmd = (await commander(c1, artB)).d.commandes?.[0];
  const mission = (await appel('/livraisons', { jeton: B.jeton, corps: { commande: cmd?.id, livreur: liv.livreur.id, numero: 'M', client: 'M', telephone: tel(), adresse: 'Mermoz', aEncaisser: 10000 } })).d;
  await appel(`/livreurs/missions/${mission.id}/accepter`, { jeton: liv.jeton, m: 'POST' });
  await appel(`/livreurs/missions/${mission.id}/partir`, { jeton: liv.jeton, m: 'POST' });
  const vrai = (await db.delivery.findUnique({ where: { id: mission.id } })).code;
  const essais = await Promise.all(Array.from({ length: 40 }, (_, i) => String(1000 + i)).filter((x) => x !== vrai).map((code) => appel(`/livreurs/missions/${mission.id}/livrer`, { jeton: liv.jeton, corps: { code } })));
  const testes = essais.filter((x) => x.s === 400).length;
  verif(testes <= 5, 'essayer des dizaines de codes de remise en même temps', `→ ${testes} codes essayés au lieu de 5`);
  const suivi = await appel(`/suivi/${mission.suivi}`);
  verif(!suivi.d.code, 'la boutique lit le code du client par le lien de suivi', `→ code ${suivi.d.code ? 'visible' : ''}`);
  verif((await appel(`/suivi/${'0'.repeat(32)}`)).s === 404, 'deviner un lien de suivi');
}

console.log('\n── Saturer le serveur');
{
  const gros = JSON.stringify({ telephone: '770000000', motDePasse: 'x'.repeat(3_000_000) });
  verif((await fetch(`${API}/market/clients/connexion`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: gros })).status === 413, 'envoi de 3 Mo sans compte');
  const C = await boutique('Boutique Gratuite', false);
  await db.media.create({ data: { shopId: C.id, path: 'essai', mime: 'image/jpeg', size: 2_000_000_000 } });
  const x = new FormData();
  x.append('fichier', new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8])]), 'a.jpg');
  verif([402, 413].includes((await appel('/medias', { jeton: C.jeton, form: x })).s), 'remplir le disque avec des photos');
}

console.log(`\n${ok} attaques repoussées, ${echecs.length} faille(s)`);
echecs.forEach((e) => console.log(`  - ${e}`));
await db.$disconnect();
process.exit(echecs.length ? 1 : 0);
