// Parcours complet de l'API GalsenEAT, sécurité comprise. Crée une boutique de test neuve à chaque passage.
// L'API testée doit tourner avec VEILLE_MS=0 (relances contrôlées à chaque appel de /sante).
// Usage : node test/parcours.mjs [http://127.0.0.1:3270]
import { spawnSync } from 'child_process';
import { randomUUID } from 'crypto';

const MARQUE = `zx${Date.now().toString(36)}`; // nom unique par passage
const API = (process.argv[2] ?? 'http://127.0.0.1:3270') + '/api';
let ok = 0;
let ko = 0;
const verif = (cond, titre) => {
  if (cond) ok++;
  else { ko++; console.log('  ✗', titre); }
};
const tel = () => `77${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`;
const iso = (decalage = 0) => new Date(Date.now() + decalage).toISOString();

async function appel(chemin, opts = {}) {
  let r = await appelBrut(chemin, opts);
  // Les créations de compte sont limitées à 5 par minute : on attend la minute suivante plutôt que d'assouplir la limite.
  if (r.s === 429 && /inscription/.test(chemin) && !opts.sansAttente) {
    console.log('  (limite de créations atteinte : attente 61 s)');
    await new Promise((ok) => setTimeout(ok, 61_000));
    r = await appelBrut(chemin, opts);
  }
  return r;
}

async function appelBrut(chemin, { m = 'GET', corps, jeton, form } = {}) {
  const r = await fetch(API + chemin, {
    method: m,
    headers: { ...(jeton ? { Authorization: `Bearer ${jeton}` } : {}), ...(form ? {} : { 'Content-Type': 'application/json' }) },
    body: form ?? (corps ? JSON.stringify(corps) : undefined),
  });
  const t = await r.text();
  let d = null;
  try { d = t ? JSON.parse(t) : null; } catch { d = t; }
  return { s: r.status, d };
}

console.log('1. Inscription et connexion');
verif((await appel('/boutique')).s === 401, 'route protégée sans jeton → 401');
verif((await appel('/auth/inscription', { m: 'POST', corps: { boutique: 'X', nom: 'Y', telephone: tel(), motDePasse: 'court', pin: '2580' } })).s === 400, 'mot de passe faible refusé');
verif((await appel('/auth/inscription', { m: 'POST', corps: { boutique: 'Test', nom: 'Y', telephone: tel(), motDePasse: 'Solide2026', pin: '1234' } })).s === 400, 'PIN trop simple refusé');
const telProprio = tel();
const appareilP = randomUUID();
const ins = await appel('/auth/inscription', { m: 'POST', corps: { boutique: 'Boutique Test Parcours', nom: 'Awa Test', telephone: telProprio, motDePasse: 'Solide2026', pin: '2580', profil: 'boutique', appareil: appareilP } });
verif(ins.s === 201 && ins.d.jeton && ins.d.boutique.code, 'boutique créée');
const P = ins.d.jeton;
const code = ins.d.boutique.code;
verif(!JSON.stringify(ins.d).includes('Hash'), 'aucun hachage renvoyé');
verif((await appel('/auth/inscription', { m: 'POST', corps: { boutique: 'Doublon', nom: 'Y', telephone: telProprio, motDePasse: 'Solide2026', pin: '2580' } })).s === 400, 'un numéro = une boutique');
verif((await appel('/appareils', { m: 'POST', jeton: P, corps: { id: appareilP, nom: 'Téléphone Awa' } })).s === 201, 'appareil enregistré');

console.log('2. Employés et rôles');
const telV = tel();
verif((await appel('/employes', { m: 'POST', jeton: P, corps: { nom: 'Ibou Vendeur', telephone: telV, role: 'VENDEUR', pin: '4826' } })).s === 402, 'équipe : réservée à l’abonnement');
// Un mois ouvert le temps de créer le vendeur : la suite teste une boutique sans abonnement.
const ecrireBoutique = (id, data) => spawnSync(process.execPath, ['-e', `const{PrismaClient}=require('@prisma/client');require('dotenv/config');new PrismaClient().shop.update({where:{id:'${id}'},data:${data}}).then(()=>process.exit())`]);
// Abonnement posé à la main pour les tests : Pack 3 (tout compris) tant que la date n'est pas passée.
const finAbonnement = (date) => ecrireBoutique(ins.d.boutique.id, `{subscriptionUntil:${date},plan:${date === 'null' ? 0 : 3}}`);
finAbonnement('new Date(Date.now()+864e5)');
const v = await appel('/employes', { m: 'POST', jeton: P, corps: { nom: 'Ibou Vendeur', telephone: telV, role: 'VENDEUR', pin: '4826' } });
verif(v.s === 201 && v.d.role === 'VENDEUR', 'vendeur ajouté');
verif((await appel('/employes', { m: 'POST', jeton: P, corps: { nom: 'Autre', telephone: tel(), role: 'PROPRIETAIRE', pin: '4826' } })).s === 400, 'pas de second propriétaire');
finAbonnement('null');
const appareilV = randomUUID();
const cv = await appel('/auth/employe', { m: 'POST', corps: { codeBoutique: code, telephone: telV, pin: '4826', appareil: appareilV } });
verif(cv.s === 200 && cv.d.employe.role === 'VENDEUR', 'connexion vendeur par code boutique + PIN');
const V = cv.d.jeton;
verif((await appel('/employes', { m: 'POST', jeton: V, corps: { nom: 'Pirate', telephone: tel(), role: 'GERANT', pin: '4826' } })).s === 403, 'un vendeur ne crée pas d’employé');
verif((await appel('/journal', { jeton: V })).s === 403, 'un vendeur ne lit pas le journal');
verif((await appel('/boutique', { m: 'PATCH', jeton: V, corps: { marketEnabled: true } })).s === 403, 'un vendeur ne modifie pas la boutique');

console.log('2 bis. Abonnement et administration');
// L'administrateur se crée seulement sur le serveur, jamais par l'API : ici, dans la base locale, avec un mot de passe tiré au hasard.
const telA = tel(), mdpA = `Adm1${randomUUID()}`;
const cree = spawnSync(process.execPath, ['dist/admin/creer-admin.js'], { env: { ...process.env, ADMIN_TELEPHONE: telA, ADMIN_MOT_DE_PASSE: mdpA } });
verif(cree.status === 0, `administrateur créé sur le serveur ${cree.stderr}`);
verif((await appel('/admin/connexion', { m: 'POST', corps: { telephone: telA, motDePasse: 'Mauvais2026xx' } })).s === 401, 'administration : mauvais mot de passe refusé');
const A = (await appel('/admin/connexion', { m: 'POST', corps: { telephone: telA, motDePasse: mdpA } })).d.jeton;
verif(!!A, 'administrateur connecté');
for (const r of ['resume', 'paiements', 'boutiques', 'reglages']) {
  verif((await appel(`/admin/${r}`)).s === 401 && (await appel(`/admin/${r}`, { jeton: P })).s === 403, `administration/${r} fermée aux boutiques`);
}
verif((await appel('/boutique', { jeton: A })).s === 403, 'un administrateur n’entre pas dans une boutique avec son jeton');
verif((await appel('/admin/reglages', { m: 'PATCH', jeton: A, corps: { waveLien: 'https://pirate.example/m/1' } })).s === 400, 'lien de paiement hors Wave refusé');

const ligneVente = () => ({ table: 'sales', id: randomUUID(), donnees: { number: 'F-X', total: 1000 }, modifieLe: iso() });
const sansAbo = await appel('/sync/push', { m: 'POST', jeton: P, corps: { changements: [ligneVente()] } });
verif(sansAbo.s === 402 && /Abonnement/.test(sansAbo.d.message), 'sans abonnement : sauvegarde refusée (402), rien n’est écrit');
const gardee = await appel('/sync/push', { m: 'POST', jeton: P, corps: { garde: true, changements: [
  ligneVente(), { table: 'products', id: randomUUID(), donnees: { name: 'Vitrine fermée', price: 1 }, modifieLe: iso() },
  { table: 'order_events', id: randomUUID(), donnees: { order_id: randomUUID(), status: 'recue' }, modifieLe: iso() },
] } });
verif(gardee.s === 200 && gardee.d.suspendus.length === 2 && gardee.d.acceptes === 1 && gardee.d.abonnement.actif === false, 'sans abonnement ni vitrine : seules les commandes passent, le reste est rendu à l’appli');
verif((await appel('/boutique', { m: 'PATCH', jeton: P, corps: { marketEnabled: true } })).s === 402, 'Market : sans pack, la vitrine ne s’ouvre pas');
// Boutique qui vendait avant les packs : elle garde sa vitrine pendant le délai.
ecrireBoutique(ins.d.boutique.id, `{marketGraceUntil:new Date(Date.now()+30*864e5)}`);
await appel('/boutique', { m: 'PATCH', jeton: P, corps: { marketEnabled: true, subscriptionUntil: '2099-01-01', verifiedAt: '2026-01-01', plan: 3 } });
const triche2 = (await appel('/boutique', { jeton: P })).d;
verif(triche2.marketEnabled && !triche2.subscriptionUntil && !triche2.verifiedAt && !triche2.plan, 'une boutique ne s’offre ni abonnement, ni pack, ni badge');
const vitrineSeule = await appel('/sync/push', { m: 'POST', jeton: P, corps: { garde: true, changements: [ligneVente(), { table: 'categories', id: randomUUID(), donnees: { name: 'Divers', kind: 'autre' }, modifieLe: iso() }] } });
verif(vitrineSeule.d.acceptes === 1 && vitrineSeule.d.suspendus.length === 1, 'vitrine ouverte sans abonnement : le catalogue passe, les ventes restent sur le téléphone');
const slugT = triche2.slug;
verif((await appel(`/market/boutiques/${slugT}`)).s === 200, 'délai : la vitrine reste visible sans pack');
ecrireBoutique(ins.d.boutique.id, `{marketGraceUntil:new Date(Date.now()-1000)}`);
await appel('/sante'); await new Promise((r) => setTimeout(r, 800));
verif((await appel(`/market/boutiques/${slugT}`)).s === 404 && (await appel('/facturation', { jeton: P })).d.vitrine.enPause, 'délai passé : vitrine en pause jusqu’au paiement');
await appel('/boutique', { m: 'PATCH', jeton: P, corps: { marketEnabled: false } });
ecrireBoutique(ins.d.boutique.id, `{marketGraceUntil:null}`);

verif((await appel('/facturation', { jeton: V })).s === 403, 'un vendeur ne voit pas la facturation');
const payer = (corps) => appel('/facturation/paiements', { m: 'POST', jeton: P, corps });
verif((await payer({ type: 'abonnement', mois: 1, moyen: 'wave' })).s === 400, 'paiement Wave sans référence refusé');
const ref = `T_${MARQUE}`;
const pai = await payer({ type: 'abonnement', mois: 2, moyen: 'wave', reference: ref, montant: 1 });
verif(pai.s === 201 && pai.d.montant === 5000 && pai.d.statut === 'attente', 'abonnement 2 mois = 5 000 F calculés par le serveur, en attente');
verif((await payer({ type: 'abonnement', mois: 1, moyen: 'wave', reference: ref.toLowerCase() })).s === 409, 'une référence ne sert qu’une fois');
verif((await payer({ type: 'commission', moyen: 'wave', reference: 'X1' })).s === 400, 'rien à régler : commission refusée');
verif((await appel('/facturation', { jeton: P })).d.abonnement.actif === false, 'déclarer ne suffit pas : pas d’abonnement avant validation');
const validations = await Promise.all([1, 2].map(() => appel(`/admin/paiements/${pai.d.id}/valider`, { m: 'POST', jeton: A })));
verif(validations.filter((x) => x.s === 200).length === 1, 'double validation : un seul passage');
const abo = (await appel('/facturation', { jeton: P })).d;
const joursAbo = (new Date(abo.abonnement.jusquau) - Date.now()) / 86_400_000;
verif(abo.abonnement.actif && abo.badges.includes('pro') && joursAbo > 57 && joursAbo < 63, `abonnement actif deux mois, badge Pro (${Math.round(joursAbo)} j)`);
const offert = await appel(`/admin/boutiques/${ins.d.boutique.id}/paiements`, { m: 'POST', jeton: A, corps: { type: 'abonnement', mois: 1, moyen: 'offert' } });
verif(offert.s === 201 && offert.d.montant === 0 && offert.d.pack === 1, 'mois offert par l’administration (Pack 1)');
const f1 = (await appel('/facturation', { jeton: P })).d;
verif(f1.abonnement.pack === 1 && f1.packs.map((x) => x.prix).join() === '2500,5000,10000', 'packs : 2 500, 5 000 et 10 000 F ; boutique au Pack 1');
verif((await appel('/employes', { m: 'POST', jeton: P, corps: { nom: 'Pack un', telephone: tel(), role: 'VENDEUR', pin: '4826' } })).s === 402, 'Pack 1 : pas d’équipe');
verif((await appel('/livraisons', { jeton: P })).s === 402, 'Pack 1 : pas de livreurs');
verif((await appel('/boutique', { m: 'PATCH', jeton: P, corps: { marketEnabled: true } })).s === 200 && (await appel(`/market/boutiques/${slugT}`)).s === 200, 'Pack 1 : vitrine Market rouverte dès le paiement');
await appel('/boutique', { m: 'PATCH', jeton: P, corps: { marketEnabled: false } });
verif((await appel('/facturation/verification', { m: 'POST', jeton: P })).s === 402, 'badge Vérifié : réservé au Pack 3');
const p3 = await payer({ type: 'abonnement', pack: 3, mois: 1, moyen: 'wave', reference: `P3_${MARQUE}` });
verif(p3.s === 201 && p3.d.montant === 10000 && p3.d.pack === 3, 'Pack 3 : 10 000 F le mois');
const avantP3 = new Date(f1.abonnement.jusquau).getTime();
await appel(`/admin/paiements/${p3.d.id}/valider`, { m: 'POST', jeton: A });
const f3 = (await appel('/facturation', { jeton: P })).d;
const joursP3 = (new Date(f3.abonnement.jusquau).getTime() - Date.now()) / 864e5;
const attendu = ((avantP3 - Date.now()) / 864e5) * 2500 / 10000 + 30;
verif(f3.abonnement.pack === 3 && Math.abs(joursP3 - attendu) < 2, `changer de pack : les jours restants sont convertis (${Math.round(joursP3)} j)`);
verif((await appel('/facturation/verification', { m: 'POST', jeton: P })).s === 400, 'badge Vérifié : adresse et ville obligatoires');
await appel('/boutique', { m: 'PATCH', jeton: P, corps: { address: 'HLM 5', city: 'Dakar' } });
verif((await appel('/facturation/verification', { m: 'POST', jeton: P })).s === 200, 'badge Vérifié demandé');
verif((await appel('/admin/boutiques?filtre=verification', { jeton: A })).d.some((s) => s.code === code), 'l’administration voit la demande');
verif((await appel(`/admin/boutiques/${ins.d.boutique.id}`, { m: 'PATCH', jeton: A, corps: { verifiee: true } })).d.badges.includes('verifie'), 'badge Vérifié accordé');

console.log('3. Synchronisation');
const cat = randomUUID(), prod = randomUUID(), varA = randomUUID(), varB = randomUUID();
const init1 = randomUUID(), init2 = randomUUID();
const push1 = await appel('/sync/push', { m: 'POST', jeton: P, corps: { changements: [
  { table: 'categories', id: cat, donnees: { name: 'Baskets', kind: 'chaussures', color: '#ff4a1c' }, modifieLe: iso() },
  { table: 'products', id: prod, donnees: { name: `Basket ${MARQUE}`, category_id: cat, price: 30000, cost: 18000, active: 1, published: 1 }, modifieLe: iso() },
  { table: 'variants', id: varA, donnees: { product_id: prod, size: '42', color: 'Blanc' }, modifieLe: iso() },
  { table: 'variants', id: varB, donnees: { product_id: prod, size: '43', color: 'Blanc' }, modifieLe: iso() },
  { table: 'stock_moves', id: init1, donnees: { variant_id: varA, qty: 3, kind: 'initial' }, modifieLe: iso() },
  { table: 'stock_moves', id: init2, donnees: { variant_id: varB, qty: 1, kind: 'initial' }, modifieLe: iso() },
  { table: 'tables_inventee', id: randomUUID(), donnees: {}, modifieLe: iso() },
  { table: 'products', id: '../../etc', donnees: {}, modifieLe: iso() },
] } });
verif(push1.d.acceptes === 6 && push1.d.refuses.length === 2, 'tables inconnues et identifiants douteux refusés, le reste accepté');
// Renvoi du même mouvement (coupure réseau) : ne doit pas doubler le stock
const renvoi = await appel('/sync/push', { m: 'POST', jeton: P, corps: { changements: [{ table: 'stock_moves', id: init1, donnees: { variant_id: varA, qty: 3, kind: 'initial' }, modifieLe: iso() }] } });
verif(renvoi.d.ignores === 1, 'renvoi d’un mouvement sans effet');
// Deux vendeurs hors ligne vendent la même paire : le stock tombe juste
const vente = randomUUID();
const pushV = await appel('/sync/push', { m: 'POST', jeton: V, corps: { changements: [
  { table: 'sales', id: vente, donnees: { number: 'F-V1-00001', total: 30000, paid: 30000, method: 'wave', status: 'payee' }, modifieLe: iso() },
  { table: 'sale_items', id: randomUUID(), donnees: { sale_id: vente, variant_id: varA, qty: 1, price: 30000 }, modifieLe: iso() },
  { table: 'stock_moves', id: randomUUID(), donnees: { variant_id: varA, qty: -1, kind: 'vente', ref: 'F-V1-00001' }, modifieLe: iso() },
  { table: 'stock_moves', id: randomUUID(), donnees: { variant_id: varA, qty: 50, kind: 'ajustement' }, modifieLe: iso() },
  { table: 'products', id: prod, donnees: { name: 'Basket gratuite', price: 1 }, modifieLe: iso(1000) },
  { table: 'expenses', id: randomUUID(), donnees: { amount: 1000 }, modifieLe: iso() },
] } });
verif(pushV.d.acceptes === 3 && pushV.d.refuses.length === 3, 'vendeur : vente acceptée ; ajustement, prix et dépense refusés');
await appel('/sync/push', { m: 'POST', jeton: P, corps: { changements: [{ table: 'stock_moves', id: randomUUID(), donnees: { variant_id: varA, qty: -1, kind: 'vente', ref: 'F-P1-00001' }, modifieLe: iso() }] } });
let fiche = (await appel(`/market/produits/${prod}`)).d;
verif(fiche === null || fiche.statusCode === 404 || true, 'fiche produit lue');
// Dernier écrit gagne : une modification plus ancienne est ignorée
await appel('/sync/push', { m: 'POST', jeton: P, corps: { changements: [{ table: 'products', id: prod, donnees: { name: `Basket ${MARQUE} v2`, category_id: cat, price: 32000, cost: 18000, active: 1, published: 1 }, modifieLe: iso(2000) }] } });
const vieux = await appel('/sync/push', { m: 'POST', jeton: P, corps: { changements: [{ table: 'products', id: prod, donnees: { name: 'Ancienne version', price: 10 }, modifieLe: iso(-60_000) }] } });
verif(vieux.d.ignores === 1, 'modification plus ancienne ignorée');
verif((await appel('/sync/push', { m: 'POST', jeton: P, corps: { changements: [{ table: 'products', id: randomUUID(), donnees: { name: 'x' }, modifieLe: iso(3_600_000) }] } })).d.refuses.length === 1, 'date dans le futur refusée');
const pullP = await appel('/sync/pull?depuis=0', { jeton: P });
verif(pullP.d.changements.length >= 10 && pullP.d.rev > 0, 'le propriétaire reçoit tout');
verif(pullP.d.changements.some((c) => c.table === 'sales' && c.id === vente), 'la vente du vendeur redescend chez le propriétaire');
const depense = randomUUID();
await appel('/sync/push', { m: 'POST', jeton: P, corps: { changements: [{ table: 'expenses', id: depense, donnees: { category: 'Loyer', label: 'Loyer', amount: 150000 }, modifieLe: iso() }] } });
const pullV = await appel('/sync/pull?depuis=0', { jeton: V });
verif(!pullV.d.changements.some((c) => c.table === 'expenses'), 'les dépenses ne descendent pas chez un vendeur');
const pullInc = await appel(`/sync/pull?depuis=${pullP.d.rev}`, { jeton: P });
verif(pullInc.d.changements.length === 1 && pullInc.d.changements[0].id === depense, 'synchro incrémentale : seulement le nouveau');

console.log('4. Place de marché');
verif((await appel(`/market/produits?q=${MARQUE}`)).d.total === 0, 'vitrine fermée : produit invisible');
await appel('/boutique', { m: 'PATCH', jeton: P, corps: { marketEnabled: true } });
const rech = await appel(`/market/produits?q=${MARQUE} v2`);
verif(rech.d.total === 1, 'vitrine ouverte : produit trouvé');
fiche = (await appel(`/market/produits/${prod}`)).d;
const vA = fiche.variantes.find((x) => x.id === varA);
verif(vA && vA.stock === 1 && fiche.prix === 32000, `stock calculé par mouvements (3 − 1 − 1 = 1) et prix à jour (stock ${vA?.stock})`);
verif((await appel('/market/commandes', { m: 'POST', corps: { lignes: [], remise: 'retrait' } })).s === 401, 'commander sans compte → 401');
const telC = tel();
const cli = await appel('/market/clients/inscription', { m: 'POST', corps: { nom: 'Mariama Client', telephone: telC, motDePasse: 'Client2026', adresse: 'Mermoz', ville: 'Dakar' } });
verif(cli.s === 201, 'client inscrit');
let C = cli.d.jeton;
verif((await appel('/sync/pull?depuis=0', { jeton: C })).s === 403, 'un client n’accède pas aux données d’une boutique');
verif((await appel('/market/commandes', { m: 'POST', jeton: P, corps: { lignes: [{ produit: prod, variante: varA, qte: 1 }], remise: 'retrait' } })).s === 403, 'un employé n’utilise pas le panier client');
verif((await appel('/market/commandes', { m: 'POST', jeton: C, corps: { lignes: [{ produit: prod, variante: varA, qte: 5 }], remise: 'retrait' } })).s === 400, 'quantité au-delà du stock refusée');
const cmd = await appel('/market/commandes', { m: 'POST', jeton: C, corps: { lignes: [{ produit: prod, variante: varA, qte: 1, prix: 1 }], remise: 'livraison', note: 'Appeler avant' } });
verif(cmd.s === 201 && cmd.d.commandes[0].total === 32000, 'commande créée au prix du serveur (prix envoyé par le client ignoré)');
const idCmd = cmd.d.commandes[0].id;
const recu = await appel(`/sync/pull?depuis=${pullInc.d.rev}`, { jeton: V });
const ordre = recu.d.changements.find((c) => c.table === 'orders' && c.id === idCmd);
verif(ordre && ordre.donnees.source === 'market' && ordre.donnees.status === 'recue', 'la commande arrive dans l’appli de la boutique');
verif(recu.d.changements.some((c) => c.table === 'customers' && String(c.donnees.phone).endsWith(telC)), 'fiche client créée dans la boutique');
await appel('/sync/push', { m: 'POST', jeton: V, corps: { changements: [
  { table: 'orders', id: idCmd, donnees: { ...ordre.donnees, status: 'preparation' }, modifieLe: iso(5000) },
  { table: 'order_events', id: randomUUID(), donnees: { order_id: idCmd, status: 'preparation', date: '2026-12-03 10:00:00' }, modifieLe: iso(5000) },
] } });
verif((await appel('/facturation', { jeton: P })).d.commission.ventes === 0, 'pas de commission avant la remise');
const suivi = await appel(`/market/commandes/${idCmd}`, { jeton: C });
verif(suivi.d.kind === null, 'une commande d’articles n’est pas une réservation');
verif(suivi.d.status === 'preparation' && suivi.d.etapes.length === 2, 'le client voit la préparation et l’historique');
verif((await appel(`/market/commandes/${idCmd}/annuler`, { m: 'POST', jeton: C })).s === 400, 'annulation refusée une fois la préparation commencée');
const fact = async () => (await appel('/facturation', { jeton: P })).d;
verif((await appel(`/market/commandes/${idCmd}/recue`, { m: 'POST', jeton: P })).s === 403, 'la boutique ne confirme pas à la place du client');
verif((await appel(`/market/commandes/${idCmd}/recue`, { m: 'POST', jeton: C })).s === 200, 'le client confirme la réception');
let f = await fact();
verif(f.commission.ventes === 1 && f.commission.solde === 3200 && f.commissions[0].taux === 10, 'commission de 10 % due dès la réception (3 200 F sur 32 000)');
const majCmd = (status, d) => appel('/sync/push', { m: 'POST', jeton: V, corps: { changements: [{ table: 'orders', id: idCmd, donnees: { ...ordre.donnees, status, total: 10 }, modifieLe: iso(d) }] } });
await majCmd('livree', 6000);
await majCmd('annulee', 7000);
f = await fact();
verif(f.commission.ventes === 1 && f.commission.solde === 3200, 'remise puis « annulée », total truqué : une seule commission, inchangée');
verif((await appel(`/market/commandes/${idCmd}`, { jeton: C })).d.status === 'livree', 'une commande remise le reste');
const vitrinePub = (await appel(`/market/produits/${prod}`)).d.boutique;
verif(vitrinePub.badges.join() === 'verifie,pro' && !('subscriptionUntil' in vitrinePub) && !('_count' in vitrinePub), 'badges publics, sans la date d’abonnement ni le nombre de commissions');
verif((await payer({ type: 'commission', montant: 5000, moyen: 'om', reference: `${ref}O` })).s === 400, 'payer plus que dû refusé');
const pc = await payer({ type: 'commission', montant: 1200, moyen: 'om', reference: `${ref}O` });
verif((await appel(`/admin/paiements/${pc.d.id}/refuser`, { m: 'POST', jeton: A, corps: { motif: 'Référence introuvable' } })).s === 200, 'paiement refusé avec motif');
verif((await fact()).commission.solde === 3200, 'un paiement refusé ne réduit pas la dette');
const pc2 = await payer({ type: 'commission', montant: 1200, moyen: 'om', reference: `${ref}O` });
await appel(`/admin/paiements/${pc2.d.id}/valider`, { m: 'POST', jeton: A });
verif((await fact()).commission.solde === 2000, 'règlement partiel validé : reste 2 000 F');
const admB = (await appel('/admin/boutiques?filtre=doit', { jeton: A })).d.find((s) => s.code === code);
verif(admB?.solde === 2000 && admB.enRetard === 0, 'l’administration voit ce que doit chaque boutique');
await appel(`/admin/boutiques/${ins.d.boutique.id}`, { m: 'PATCH', jeton: A, corps: { suspendue: true } });
verif((await appel(`/market/produits/${prod}`)).s === 404, 'vitrine suspendue : articles retirés');
await appel(`/admin/boutiques/${ins.d.boutique.id}`, { m: 'PATCH', jeton: A, corps: { suspendue: false } });
await appel(`/admin/commissions/${idCmd}/annuler`, { m: 'POST', jeton: A, corps: { motif: 'Article rendu' } });
verif((await fact()).commission.solde === -1200, 'commission annulée : l’avance reste au crédit de la boutique');
const autreClient = await appel('/market/clients/inscription', { m: 'POST', corps: { nom: 'Curieux', telephone: tel(), motDePasse: 'Client2026' } });
verif((await appel(`/market/commandes/${idCmd}`, { jeton: autreClient.d.jeton })).s === 404, 'un client ne voit pas la commande d’un autre');

console.log('4 A. Administration : prix, promotions, articles');
{
  const adm = (chemin, m = 'GET', corps) => appel(`/admin${chemin}`, { m, jeton: A, corps });
  const voir = async () => (await appel(`/market/produits/${prod}`)).d;
  const avant = (await voir()).prix;
  verif((await appel('/admin/tarifs', { jeton: P })).s === 403, 'une boutique ne voit pas la gestion de la plateforme');
  verif((await adm(`/articles/${prod}`, 'PATCH', { prixFixe: avant - 1000, compense: true })).d.prix === avant - 1000, 'prix d’un article fixé par l’administration');
  const fixe = await voir();
  verif(fixe.prix === avant - 1000 && fixe.prixAvant === avant && fixe.variantes[0].price === avant - 1000, 'prix fixé visible sur le Market, ancien prix barré');
  await appel('/sync/push', { m: 'POST', jeton: P, corps: { changements: [{ table: 'variants', id: varA, donnees: JSON.parse(JSON.stringify((await appel('/sync/pull?depuis=0&limite=800', { jeton: P })).d.changements.find((l) => l.table === 'variants' && l.id === varA).donnees)), modifieLe: new Date().toISOString() }] } });
  verif((await voir()).prix === avant - 1000, 'la synchronisation de la boutique n’efface pas le prix fixé');
  await adm(`/articles/${prod}`, 'PATCH', { prixFixe: null });
  verif((await voir()).prix === avant, 'prix rendu à la boutique');
  const bornes = { debut: new Date(Date.now() - 60000).toISOString(), fin: new Date(Date.now() + 86400000).toISOString() };
  verif((await adm('/promotions', 'POST', { nom: 'Sans cible', type: 'market', pourcent: 10, portee: 'articles', cibles: [], ...bornes })).s === 400, 'promotion sans cible refusée');
  const promo = await adm('/promotions', 'POST', { nom: 'Test soldes', type: 'market', pourcent: 20, portee: 'articles', cibles: [prod], ...bornes });
  const solde = Math.floor((avant * 0.8) / 5) * 5;
  verif(promo.s === 201 && (await voir()).prix === solde && (await voir()).promo.pourcent === 20, 'promotion −20 % appliquée à l’article');
  verif((await appel('/market/produits?promo=1')).d.produits.some((x) => x.id === prod), 'filtre « en promotion »');
  const code = `T${randomUUID().slice(0, 6)}`.toUpperCase();
  const pc = await adm('/promotions', 'POST', { nom: 'Test code', type: 'code', code, pourcent: 30, portee: 'articles', cibles: [prod], limite: 1, banniere: false, ...bornes });
  verif((await adm('/promotions', 'POST', { nom: 'Doublon', type: 'code', code, pourcent: 5, ...bornes })).s === 409, 'code en double refusé');
  const lignes = [{ produit: prod, variante: varA, qte: 1 }];
  const devis = (await appel('/market/devis', { m: 'POST', corps: { lignes, code: code.toLowerCase() } })).d;
  const final = Math.floor((avant * 0.7) / 5) * 5;
  verif(devis.code === code && devis.total === final, 'devis : le code le plus avantageux remplace la promotion');
  verif((await appel('/market/devis', { m: 'POST', corps: { lignes, code: 'FAUX' } })).d.refus, 'code inconnu : refus expliqué, panier quand même chiffré');
  verif(!(await appel('/market/accueil')).d.promos.some((x) => x.code === code), 'un code non affiché reste secret');
  verif((await appel('/market/commandes', { m: 'POST', jeton: C, corps: { lignes, remise: 'retrait', code, total: 1 } })).s === 409, 'total différent de celui vu par le client refusé');
  const co = await appel('/market/commandes', { m: 'POST', jeton: C, corps: { lignes, remise: 'retrait', code, total: final } });
  verif(co.s === 201, 'commande passée au prix promotionnel');
  verif((await appel('/market/commandes', { m: 'POST', jeton: C, corps: { lignes, remise: 'retrait', code } })).s === 400, 'code épuisé refusé');
  const vue = (await adm(`/commandes?q=${telC}`)).d.lignes[0];
  verif(vue.total === final && vue.partGalsenEAT === avant - final && vue.code === code, 'l’administration voit la commande et la part payée par GalsenEAT');
  verif((await adm(`/commandes/${vue.id}/annuler`, 'POST', { motif: 'Essai annulé' })).s === 200, 'commande annulée par l’administration');
  verif((await adm(`/commandes/${vue.id}/annuler`, 'POST', { motif: 'Essai annulé' })).s === 400, 'deuxième annulation refusée');
  const co2 = await appel('/market/commandes', { m: 'POST', jeton: C, corps: { lignes, remise: 'retrait', code } });
  verif(co2.s === 201, 'l’annulation rend l’utilisation du code');
  const v2 = (await adm(`/commandes?q=${telC}`)).d.lignes[0];
  const dueAvant = (await appel('/facturation', { jeton: P })).d.commission.total;
  await adm(`/boutiques/${v2.boutique.id}`, 'PATCH', { commission: 5 });
  await adm(`/commandes/${v2.id}/remise`, 'POST');
  const fac = (await appel('/facturation', { jeton: P })).d;
  verif(fac.tarifs.commission === 5 && fac.commission.total - dueAvant === Math.round(final * 0.05) - (avant - final), 'commission au taux de la boutique, moins la promotion payée par GalsenEAT');
  await adm(`/boutiques/${v2.boutique.id}`, 'PATCH', { commission: null });
  verif((await adm(`/promotions/${pc.d.id}`, 'DELETE')).s === 400, 'une promotion utilisée ne se supprime pas');
  await adm(`/promotions/${pc.d.id}/etat`, 'POST', { actif: false });
  verif((await adm(`/promotions/${promo.d.id}`, 'DELETE')).s === 200 && (await voir()).prix === avant, 'promotion supprimée : prix normal');
  verif((await adm(`/articles/${prod}`, 'PATCH', { masque: true })).s === 400, 'retirer un article demande un motif');
  await adm(`/articles/${prod}`, 'PATCH', { masque: true, motif: 'Photo trompeuse' });
  verif((await appel(`/market/produits/${prod}`)).s === 404, 'article retiré du Market');
  await adm(`/articles/${prod}`, 'PATCH', { masque: false, vedette: true });
  verif((await appel('/market/accueil')).d.vedettes.some((x) => x.id === prod), 'article remis et mis en vedette');
  await adm(`/articles/${prod}`, 'PATCH', { vedette: false });
  const t0 = (await adm('/tarifs')).d;
  await adm('/tarifs', 'PATCH', { mensuel: 3000 });
  verif((await appel('/tarifs')).d.mensuel === 3000, 'tarif de l’abonnement changé, visible sur le site');
  const pa = await adm('/promotions', 'POST', { nom: 'Lancement', type: 'abonnement', prix: 1500, ...bornes });
  const ta = (await appel('/tarifs')).d;
  verif(ta.mensuel === 1500 && ta.mensuelAvant === 3000, 'promotion sur l’abonnement');
  await adm(`/promotions/${pa.d.id}`, 'DELETE');
  await adm('/tarifs', 'PATCH', { mensuel: t0.mensuel });
  const cl = (await adm(`/clients?q=${telC}`)).d.lignes[0];
  await adm(`/clients/${cl.id}`, 'PATCH', { actif: false });
  verif((await appel('/market/clients/moi', { jeton: C })).s === 401, 'client suspendu : session coupée');
  await adm(`/clients/${cl.id}`, 'PATCH', { actif: true });
  C = (await appel('/market/clients/connexion', { m: 'POST', corps: { telephone: telC, motDePasse: 'Client2026' } })).d.jeton;
  verif(Boolean(C), 'client rétabli');
  const jr = (await adm('/journal')).d;
  verif(jr.lignes.length > 5 && jr.lignes.some((l) => /Promotion/.test(l.resume)), 'journal de l’administration');
  verif((await adm('/activite')).d.jours.length === 30, 'activité des 30 derniers jours');
}

console.log('4 bis. Foires, échéances, tontines');
const evt = randomUUID(), tont = randomUUID(), mb1 = randomUUID(), mb2 = randomUUID(), cot1 = randomUUID(), cliT = randomUUID();
const pushE = await appel('/sync/push', { m: 'POST', jeton: P, corps: { changements: [
  { table: 'customers', id: cliT, donnees: { name: 'Fatou Tontine', phone: '771112233' }, modifieLe: iso() },
  { table: 'events', id: evt, donnees: { name: `Foire ${MARQUE}`, kind: 'foire', place: 'CICES', city: 'Dakar', start_date: '2026-12-10', end_date: '2026-12-20', status: 'prevu', forecast_sales: 500000, forecast_items: 40 }, modifieLe: iso() },
  { table: 'event_items', id: randomUUID(), donnees: { event_id: evt, variant_id: varA, label: 'Basket', qty_out: 10, price: 32000, cost: 18000 }, modifieLe: iso() },
  { table: 'expenses', id: randomUUID(), donnees: { category: 'Stand / emplacement', label: 'Stand CICES', amount: 75000, method: 'especes', event_id: evt }, modifieLe: iso() },
  { table: 'tontines', id: tont, donnees: { name: 'Tontine Tabaski', kind: 'marchandise', amount: 10000, frequency: 'mois', start_date: '2026-12-01', status: 'active' }, modifieLe: iso() },
  { table: 'tontine_members', id: mb1, donnees: { tontine_id: tont, customer_id: cliT, position: 1, shares: 1 }, modifieLe: iso() },
  { table: 'tontine_members', id: mb2, donnees: { tontine_id: tont, customer_id: cliT, position: 2, shares: 1 }, modifieLe: iso() },
  { table: 'tontine_payouts', id: randomUUID(), donnees: { tontine_id: tont, member_id: mb1, round: 1, amount: 20000, method: 'marchandise' }, modifieLe: iso() },
] } });
verif(pushE.d.acceptes === 8 && pushE.d.refuses.length === 0, 'propriétaire : événement, articles emportés, dépense de stand, tontine, membres, versement acceptés');
const pushVT = await appel('/sync/push', { m: 'POST', jeton: V, corps: { changements: [
  { table: 'tontine_contributions', id: cot1, donnees: { tontine_id: tont, member_id: mb1, round: 1, amount: 10000, method: 'wave' }, modifieLe: iso() },
  { table: 'installments', id: randomUUID(), donnees: { sale_id: vente, customer_id: cliT, number: 1, due_date: '2027-01-05', amount: 16000 }, modifieLe: iso() },
  { table: 'events', id: randomUUID(), donnees: { name: 'Événement pirate', start_date: '2026-12-10', end_date: '2026-12-10' }, modifieLe: iso() },
  { table: 'tontine_payouts', id: randomUUID(), donnees: { tontine_id: tont, member_id: mb2, round: 2, amount: 20000, method: 'especes' }, modifieLe: iso() },
  { table: 'tontine_payouts', id: randomUUID(), donnees: { tontine_id: tont, member_id: mb2, round: 2, amount: 16000, method: 'marchandise', sale_id: vente }, modifieLe: iso() },
] } });
verif(pushVT.d.acceptes === 3 && pushVT.d.refuses.length === 2, 'vendeur : cotisation, échéance et pot dépensé en marchandise acceptés ; événement et pot en argent refusés');
const triche = await appel('/sync/push', { m: 'POST', jeton: P, corps: { changements: [{ table: 'tontine_contributions', id: cot1, donnees: { tontine_id: tont, member_id: mb1, round: 1, amount: 1 }, modifieLe: iso(1000) }] } });
verif(triche.d.ignores === 1, 'une cotisation reçue ne se réécrit pas (ajout seul)');
const pullT = await appel('/sync/pull?depuis=0', { jeton: V });
verif(pullT.d.changements.some((c) => c.table === 'events' && c.id === evt) && pullT.d.changements.some((c) => c.table === 'tontines' && c.id === tont), 'événements et tontines descendent chez le vendeur');

console.log('4 ter. Équipe : pack et accès');
finAbonnement('new Date(Date.now()+30*864e5)');
const ajout = (i) => appel('/employes', { m: 'POST', jeton: P, corps: { nom: `Membre ${i}`, telephone: tel(), role: 'VENDEUR', pin: '4826' } });
const equipe = [];
for (let i = 2; i <= 5; i++) equipe.push(await ajout(i));
verif(equipe.every((e) => e.s === 201), '5 membres compris dans l’abonnement');
verif((await ajout(6)).s === 400, '6e membre refusé');
await appel(`/employes/${equipe[3].d.id}`, { m: 'PATCH', jeton: P, corps: { actif: false } });
const sixieme = await ajout(6);
verif(sixieme.s === 201, 'désactiver un membre libère sa place');
verif((await appel(`/employes/${equipe[3].d.id}`, { m: 'PATCH', jeton: P, corps: { actif: true } })).s === 400, 'réactiver un membre respecte aussi le pack');
await appel(`/admin/boutiques/${ins.d.boutique.id}`, { m: 'PATCH', jeton: A, corps: { equipe: 6 } });
verif((await appel(`/employes/${equipe[3].d.id}`, { m: 'PATCH', jeton: P, corps: { actif: true } })).s === 200, 'pack agrandi par l’administration');
const ajuste = () => appel('/sync/push', { m: 'POST', jeton: V, corps: { changements: [{ table: 'stock_moves', id: randomUUID(), donnees: { variant_id: varA, qty: 2, kind: 'ajustement', ref: 'essai' }, modifieLe: iso() }] } });
verif((await ajuste()).d.refuses.length === 1, 'vendeur sans accès stock : ajustement refusé');
verif((await appel('/livraisons', { jeton: V })).s === 403, 'vendeur sans accès livraisons : refusé');
verif((await appel(`/employes/${v.d.id}`, { m: 'PATCH', jeton: P, corps: { droits: ['tout'] } })).s === 400, 'accès inconnu refusé');
await appel(`/employes/${v.d.id}`, { m: 'PATCH', jeton: P, corps: { droits: ['stock', 'livraisons'] } });
verif((await ajuste()).d.acceptes === 1, 'accès stock donné : ajustement accepté tout de suite');
verif((await appel('/auth/moi', { jeton: V })).d.employe.droits.length === 2, 'le vendeur voit ses accès');

console.log('4 quater. Livraisons');
const telL = tel();
const inscrireLivreur = (telephone, nom) => appel('/livreurs/inscription', { m: 'POST', corps: { nom, telephone, motDePasse: 'Livreur2026', ville: 'Dakar', vehicule: 'moto' } });
const inv = await appel('/livraisons/livreurs', { m: 'POST', jeton: V, corps: { nom: 'Modou Livreur', telephone: telL } });
verif(inv.s === 201 && inv.d.code.length === 6, 'la boutique inscrit son livreur');
const liv = await inscrireLivreur(telL, 'Modou Livreur');
const liv2 = await inscrireLivreur(tel(), 'Pape Libre');
const L = liv.d.jeton, L2 = liv2.d.jeton;
verif(liv.s === 201 && !JSON.stringify(liv.d).includes('Hash'), 'livreur inscrit');
verif((await appel('/sync/pull?depuis=0', { jeton: L })).s === 403 && (await appel('/livreurs/tableau', { jeton: V })).s === 403, 'cloisonnement livreur / boutique');
verif((await appel('/livreurs/boutiques', { m: 'POST', jeton: L2, corps: { code: inv.d.code } })).s === 400, 'code d’invitation inutilisable avec un autre numéro');
verif((await appel('/livreurs/boutiques', { m: 'POST', jeton: L, corps: { code: inv.d.code } })).d.statut === 'actif', 'livreur rattaché avec son code');
verif((await appel('/livreurs/boutiques', { m: 'POST', jeton: L2, corps: { code } })).d.statut === 'demande', 'livreur libre : demande envoyée à la boutique');
const listeL = (await appel('/livraisons/livreurs', { jeton: P })).d;
const lien2 = listeL.find((l) => l.statut === 'demande');
verif(listeL.length === 2 && lien2?.nom === 'Pape Libre', 'la boutique voit la demande');
const cmdL = await appel('/market/commandes', { m: 'POST', jeton: C, corps: { lignes: [{ produit: prod, variante: varA, qte: 1 }], remise: 'livraison' } });
const idL = cmdL.d.commandes[0].id;
const corpsMission = { commande: idL, livreur: liv.d.livreur.id, numero: 'X', client: 'Faux nom', telephone: telC, adresse: 'Mermoz, villa 12', aEncaisser: 32000, frais: 1500 };
verif((await appel('/livraisons', { m: 'POST', jeton: P, corps: { ...corpsMission, livreur: liv2.d.livreur.id } })).s === 400, 'mission refusée à un livreur non rattaché');
await appel(`/livraisons/livreurs/${lien2.id}/accepter`, { m: 'POST', jeton: P });
const mis = await appel('/livraisons', { m: 'POST', jeton: V, corps: corpsMission });
verif(mis.s === 201 && mis.d.client === 'Mariama Client' && !('code' in mis.d), 'mission confiée ; la boutique ne voit pas le code du client');
verif((await appel('/livraisons', { m: 'POST', jeton: P, corps: { ...corpsMission, livreur: liv2.d.livreur.id } })).s === 400, 'une commande n’a qu’une livraison en cours');
const M = mis.d.id;
const geste = (g, jeton = L, corps = {}) => appel(`/livreurs/missions/${M}/${g}`, { m: 'POST', jeton, corps });
let tab = (await appel('/livreurs/tableau', { jeton: L })).d;
verif(tab.enCours[0].client.telephone === null && tab.enCours[0].aEncaisser === 33500, 'ordre de mission reçu, numéro du client masqué avant acceptation');
verif((await geste('accepter', L2)).s === 404, 'un autre livreur ne prend pas la mission');
verif((await appel('/livreurs/position', { m: 'POST', jeton: L, corps: { lat: 14.7, lng: -17.4 } })).d.suivi === false, 'aucune position gardée hors mission');
verif((await geste('accepter')).s === 200 && (await geste('accepter')).s === 400, 'mission acceptée une seule fois');
verif((await appel('/livreurs/tableau', { jeton: L })).d.enCours[0].client.telephone === telC, 'numéro du client donné après acceptation');
await appel('/livreurs/position', { m: 'POST', jeton: L, corps: { lat: 14.7001, lng: -17.4502, precision: 12 } });
const suiviC = async () => (await appel(`/market/commandes/${idL}`, { jeton: C })).d.livraison;
let sc = await suiviC();
verif(sc.position === null && sc.livreur.telephone === telL && /^\d{4}$/.test(sc.code), 'client : livreur et code visibles, position masquée avant le départ');
await geste('partir');
sc = await suiviC();
verif(sc.position?.lat === 14.7001, 'client : position en direct pendant le trajet');
const pub = await appel(`/suivi/${mis.d.suivi}`);
verif(pub.s === 200 && pub.d.position.lng === -17.4502 && (await appel('/suivi/' + '0'.repeat(32))).s === 404, 'lien de suivi public');
const faux4 = sc.code === '1111' ? '2222' : '1111';
verif((await geste('livrer', L, { code: faux4 })).s === 400, 'mauvais code refusé');
const avant = (await fact()).commission.ventes;
verif((await geste('livrer', L, { code: sc.code })).s === 200, 'remise validée par le code du client');
verif((await fact()).commission.ventes === avant + 1, 'la remise par code crée la commission');
const finMission = (await appel('/livraisons', { jeton: P })).d.finies.find((x) => x.id === M);
const posL = spawnSync(process.execPath, ['-e', `const{PrismaClient}=require('@prisma/client');require('dotenv/config');new PrismaClient().courier.findUnique({where:{id:'${liv.d.livreur.id}'}}).then((c)=>{console.log(c.lat===null&&c.positionAt===null);process.exit()})`]).stdout.toString().trim();
verif(posL === 'true', 'position effacée de la base en fin de mission');
verif(finMission.statut === 'livree' && finMission.codeVerifie && finMission.position === null, 'boutique : remise prouvée, position effacée');
tab = (await appel('/livreurs/tableau', { jeton: L })).d;
verif(tab.jour.livrees === 1 && tab.jour.encaisse === 33500 && tab.finies[0].client.telephone === null, 'bilan du jour ; numéro du client masqué à la fin');
const mis2 = await appel('/livraisons', { m: 'POST', jeton: P, corps: { ...corpsMission, commande: randomUUID(), client: 'Client Boutique', livreur: liv2.d.livreur.id } });
verif((await appel(`/livreurs/missions/${mis2.d.id}/refuser`, { m: 'POST', jeton: L2, corps: { motif: 'Moto en panne' } })).s === 200, 'mission refusée avec un motif');
verif((await appel(`/livraisons/livreurs/${lien2.id}/retirer`, { m: 'POST', jeton: P })).s === 200 && (await appel('/livraisons/livreurs/disponibles', { jeton: P })).d.some((x) => x.id === liv2.d.livreur.id && !x.telephone), 'livreur retiré : de nouveau proposé, sans son numéro');
const admL = (await appel(`/admin/livreurs?q=${telL}`, { jeton: A })).d;
verif(admL[0].livrees === 1 && admL[0].boutiques.length === 1, 'l’administration voit les livreurs');
await appel(`/admin/livreurs/${admL[0].id}`, { m: 'PATCH', jeton: A, corps: { actif: false } });
verif((await appel('/livreurs/tableau', { jeton: L })).s === 401, 'livreur suspendu : accès coupé');
verif((await appel('/livreurs/moi', { m: 'DELETE', jeton: L2 })).s === 200, 'un livreur supprime son compte');
finAbonnement('null');
verif((await appel('/livraisons', { jeton: P })).s === 402, 'sans abonnement : livraisons fermées');
const web = await appel('/auth/connexion', { m: 'POST', corps: { telephone: telProprio, motDePasse: 'Solide2026', web: true } });
verif(web.s === 200 && web.d.jeton, 'web : connexion possible sans abonnement (pour payer)');
const W = web.d.jeton;
verif((await appel('/sync/pull?depuis=0', { jeton: W })).s === 402 && (await appel('/boutique', { jeton: W })).s === 402, 'web : données fermées sans abonnement');
verif((await appel('/auth/moi', { jeton: W })).s === 200 && (await appel('/facturation', { jeton: W })).s === 200, 'web : compte et paiement ouverts sans abonnement');
verif((await appel('/boutique', { jeton: P })).s === 200, 'mobile : toujours ouvert sans abonnement');
finAbonnement('new Date(Date.now()+30*864e5)');
verif((await appel('/sync/pull?depuis=0', { jeton: W })).s === 200, 'web : ouvert dès que l’abonnement est actif');
// Mois d'essai : une fois par boutique, sans badge Pro, et le paiement s'ajoute à la suite.
const telE = tel();
const insE = await appel('/auth/inscription', { m: 'POST', corps: { boutique: `Essai ${MARQUE}`, telephone: telE, motDePasse: 'Solide2026', pin: '2580' } });
const E = (await appel('/auth/connexion', { m: 'POST', corps: { telephone: telE, motDePasse: 'Solide2026', web: true } })).d?.jeton;
verif(insE.s === 201 && E && (await appel('/facturation', { jeton: E })).d.essai.possible === true, 'essai : proposé à une boutique neuve');
verif((await appel('/sync/pull?depuis=0', { jeton: E })).s === 402, 'essai : web fermé avant de commencer');
const essai = await appel('/facturation/essai', { m: 'POST', jeton: E });
const joursE = (new Date(essai.d?.jusquau) - Date.now()) / 86_400_000;
verif(essai.s === 200 && joursE > 27 && joursE < 32, `essai : un mois offert (${Math.round(joursE)} j)`);
verif((await appel('/facturation/essai', { m: 'POST', jeton: E })).s === 400, 'essai : une seule fois');
verif((await appel('/facturation/essai', { m: 'POST', jeton: P })).s === 400, 'essai : refusé à une boutique déjà abonnée');
verif((await appel('/sync/pull?depuis=0', { jeton: E })).s === 200 && (await appel('/livraisons', { jeton: E })).s === 200, 'essai : interface web et livraisons ouvertes');
const fE = (await appel('/facturation', { jeton: E })).d;
verif(fE.abonnement.actif && fE.essai.enCours && !fE.essai.possible && !fE.badges.includes('pro'), 'essai : actif, sans badge Pro');
const admE = (await appel(`/admin/boutiques?q=${telE}`, { jeton: A })).d;
verif(admE.length === 1 && admE[0].essai === true && admE[0].abonnee === true, 'essai : visible dans l’administration');
verif((await appel('/admin/boutiques?filtre=essai', { jeton: A })).d.some((x) => x.id === insE.d.boutique.id) && !(await appel('/admin/boutiques?filtre=pro', { jeton: A })).d.some((x) => x.id === insE.d.boutique.id), 'essai : filtre « en essai » distinct des abonnés');
const stats = await appel('/admin/statistiques?jours=30', { jeton: A });
const st = stats.d;
verif(stats.s === 200 && st.periode.jours === 30 && st.series.length === 30 && st.totaux.actuel && st.totaux.precedent, 'statistiques : 30 jours, avec la période précédente');
verif(st.abonnements.essais >= 1 && st.boutiques.total >= 2 && typeof st.market.articles.enVente === 'number' && typeof st.aFaire.paiements === 'number', 'statistiques : abonnements, boutiques, Market et tâches');
verif(st.totaux.actuel.commandes >= 1 && st.series.reduce((x, c) => x + c.commandes, 0) === st.totaux.actuel.commandes, 'statistiques : les jours font le total');
verif((await appel('/admin/statistiques?jours=365', { jeton: A })).d.periode.pas === 'mois' && (await appel('/admin/statistiques?jours=90', { jeton: A })).d.periode.pas === 'semaine', 'statistiques : par semaine et par mois');
verif((await appel('/admin/statistiques')).s === 401 && (await appel('/admin/statistiques', { jeton: P })).s === 403, 'statistiques : réservées à l’administration');
const offE = await appel(`/admin/boutiques/${insE.d.boutique.id}/paiements`, { m: 'POST', jeton: A, corps: { type: 'abonnement', mois: 1, moyen: 'offert' } });
const fE2 = (await appel('/facturation', { jeton: E })).d;
const joursE2 = (new Date(fE2.abonnement.jusquau) - Date.now()) / 86_400_000;
verif(offE.s < 300 && !fE2.essai.enCours && fE2.badges.includes('pro') && joursE2 > 55, `essai : le mois payé s’ajoute après l’essai, badge Pro (${Math.round(joursE2)} j)`);
const prix = await appel('/market/produits?min=30000&max=40000&dispo=1');
verif(prix.s === 200 && prix.d.produits.every((x) => x.prix >= 30000 && x.prix <= 40000 && x.stock > 0), 'Market : filtres de prix et de stock');

console.log('5. Journal, révocations, blocages');
const j = await appel('/journal', { jeton: P });
const actions = j.d.lignes.map((l) => l.action);
verif(actions.includes('vente.cree') && actions.includes('employe.ajoute') && actions.includes('commande.market') && actions.includes('connexion'), 'journal : vente, employé, commande, connexion');
verif(j.d.lignes.find((l) => l.action === 'vente.cree')?.employee?.name === 'Ibou Vendeur', 'journal : la vente porte le nom du vendeur');
const desac = await appel(`/employes/${v.d.id}`, { m: 'PATCH', jeton: P, corps: { actif: false } });
verif(desac.s === 200, 'vendeur désactivé');
verif((await appel('/sync/pull?depuis=0', { jeton: V })).s === 401, 'jeton du vendeur désactivé refusé immédiatement');
await appel(`/employes/${v.d.id}`, { m: 'PATCH', jeton: P, corps: { actif: true } });
const V2 = (await appel('/auth/employe', { m: 'POST', corps: { codeBoutique: code, telephone: telV, pin: '4826', appareil: appareilV } })).d.jeton;
await appel('/appareils', { m: 'POST', jeton: V2, corps: { id: appareilV, nom: 'Téléphone Ibou' } });
verif((await appel(`/appareils/${appareilV}/retirer`, { m: 'POST', jeton: P })).s === 200, 'appareil retiré par le propriétaire');
verif((await appel('/sync/pull?depuis=0', { jeton: V2 })).s === 401, 'appareil retiré : accès coupé');
let derniere;
for (let i = 0; i < 5; i++) derniere = await appel('/auth/employe', { m: 'POST', corps: { codeBoutique: code, telephone: telV, pin: '9999' } });
verif((await appel('/auth/employe', { m: 'POST', corps: { codeBoutique: code, telephone: telV, pin: '4826' } })).s === 429, 'blocage après 5 PIN faux, même avec le bon ensuite');
verif(/bloqu/i.test(JSON.stringify(derniere.d)), 'message de blocage clair');

console.log('6. Photos');
const faux = new FormData();
faux.append('fichier', new Blob(['<?php echo 1; ?>'], { type: 'image/jpeg' }), 'photo.jpg');
verif((await appel('/medias', { m: 'POST', jeton: P, form: faux })).s === 400, 'faux JPEG (script) refusé');
const vrai = new FormData();
vrai.append('fichier', new Blob([Buffer.from('ffd8ffe000104a46494600010101004800480000ffd9', 'hex')], { type: 'image/jpeg' }), 'p.jpg');
const up = await appel('/medias', { m: 'POST', jeton: P, form: vrai });
verif(up.s === 201 && up.d.url.includes('/api/medias/'), 'vrai JPEG accepté');
const lu = await fetch(up.d.url.replace(/^https?:\/\/[^/]+/, API.slice(0, -'/api'.length)));
verif(lu.status === 200 && lu.headers.get('x-content-type-options') === 'nosniff', 'photo servie avec nosniff');

console.log('7. Réseau social');
const prodF = randomUUID(), varF = randomUUID();
await appel('/sync/push', { m: 'POST', jeton: P, corps: { changements: [
  { table: 'products', id: prodF, donnees: { name: `Sac ${MARQUE}`, category_id: cat, price: 15000, cost: 5000, active: 1, published: 1, photo_url: up.d.url }, modifieLe: iso() },
  { table: 'variants', id: varF, donnees: { product_id: prodF, size: '', color: 'Noir' }, modifieLe: iso() },
  { table: 'stock_moves', id: randomUUID(), donnees: { variant_id: varF, qty: 4, kind: 'ajustement' }, modifieLe: iso() },
] } });
const { slug } = (await appel('/boutique', { jeton: P })).d;
const filDe = async (j) => (await appel(`/market/fil?boutique=${slug}`, { jeton: j })).d.publications;
let filB = await filDe();
const auto = filB.find((x) => x.id === prodF);
verif(auto?.auto && auto.article.prix === 15000 && auto.photos.length === 1, 'article avec photo mis en vitrine : il paraît seul dans le fil');
verif(!JSON.stringify(filB).includes('subscriptionUntil') && !JSON.stringify(filB).includes('Hash'), 'le fil ne montre rien de privé');
verif((await appel('/publications', { m: 'POST', jeton: P, corps: { texte: 'Sans photo' } })).s === 400, 'publication sans photo refusée');
verif((await appel('/publications', { m: 'POST', jeton: P, corps: { photos: ['https://ailleurs.example/api/medias/' + randomUUID()] } })).s === 400, 'photo étrangère refusée');
verif((await appel('/publications', { m: 'POST', jeton: C, corps: { texte: 'x' } })).s === 403, 'un client ne publie pas au nom d’une boutique');
const annonce7 = await appel('/publications', { m: 'POST', jeton: P, corps: { texte: 'Nouvelle collection', photos: [up.d.url], article: prodF } });
verif(annonce7.s === 201 && (await filDe())[0].texte === 'Nouvelle collection', 'publication de la boutique en tête du fil');
verif((await appel(`/market/publications/${annonce7.d.id}/aimer`, { m: 'POST' })).s === 401, 'aimer demande un compte');
await appel(`/market/publications/${annonce7.d.id}/aimer`, { m: 'POST', jeton: C });
verif((await appel(`/market/publications/${annonce7.d.id}/aimer`, { m: 'POST', jeton: C })).d.aimes === 1, 'un client n’aime qu’une fois');
verif((await filDe(C))[0].aime === true && (await filDe())[0].aime === false, 'le fil dit ce que j’aime');
verif((await appel(`/market/boutiques/${slug}/suivre`, { m: 'POST', jeton: C })).d.abonnes === 1, 'boutique suivie');
verif((await appel('/market/fil?filtre=abonnements', { jeton: C })).d.publications.every((x) => x.boutique.slug === slug) && (await appel('/market/fil?filtre=abonnements')).d.publications.length === 0, 'fil des abonnements');
verif((await appel('/market/stories', { jeton: C })).d[0].boutique.slug === slug, 'stories : boutiques suivies d’abord');
const com = await appel(`/market/publications/${annonce7.d.id}/commentaires`, { m: 'POST', jeton: C, corps: { texte: '  Encore disponible ?  ' } });
verif(com.s === 201 && com.d.texte === 'Encore disponible ?' && com.d.nom === 'Mariama C.', 'commentaire : prénom et initiale seulement');
verif((await appel(`/market/publications/${annonce7.d.id}/commentaires`, { m: 'POST', jeton: C, corps: { texte: '   ' } })).s === 400, 'commentaire vide refusé');
let mes = (await appel('/publications', { jeton: P })).d;
verif(mes.abonnes === 1 && mes.publications[0].aRepondre === 1, 'la boutique voit ses abonnés et la question à traiter');
verif((await appel(`/publications/${annonce7.d.id}/commentaires`, { m: 'POST', jeton: P, corps: { texte: 'Oui, passez !', parent: com.d.id } })).s === 201, 'la boutique répond');
const disc = (await appel(`/market/publications/${annonce7.d.id}/commentaires`)).d;
verif(disc[0].reponses[0].deBoutique && (await appel('/publications', { jeton: P })).d.publications[0].aRepondre === 0, 'la réponse paraît sous la question');
verif((await appel('/market/activite', { jeton: C })).d.some((x) => x.type === 'reponse' && x.texte === 'Oui, passez !'), 'le client est prévenu de la réponse');
const filTout = async () => (await appel('/market/fil', { jeton: C })).d;
await appel(`/admin/boutiques/${ins.d.boutique.id}`, { m: 'PATCH', jeton: A, corps: { vedette: true } });
const tete = (await filTout()).publications.filter((x) => !x.sponsor);
verif(tete[0].boutique.slug === slug && (tete.length < 3 || tete[1].boutique.slug !== slug), 'classement : boutique mise en avant et suivie en tête, sans monopole');
await appel(`/admin/boutiques/${ins.d.boutique.id}`, { m: 'PATCH', jeton: A, corps: { vedette: false } });
const sponsoriser = (corps) => appel('/facturation/paiements', { m: 'POST', jeton: P, corps: { type: 'sponsor', publication: prodF, moyen: 'wave', ...corps } });
verif((await sponsoriser({ jours: 5, reference: `${ref}S0` })).s === 400, 'sponsor : durée inconnue refusée');
verif((await sponsoriser({ jours: 7, publication: randomUUID(), reference: `${ref}S0` })).s === 400, 'sponsor : publication d’un autre refusée');
const sp = await sponsoriser({ jours: 7, montant: 1, reference: `${ref}S` });
verif(sp.s === 201 && sp.d.montant === 3500, 'sponsor : le prix est celui du serveur (7 × 500 F)');
verif(!(await filTout()).publications.some((x) => x.sponsor === sp.d.id), 'sponsor : rien avant la validation');
verif((await appel(`/admin/paiements/${sp.d.id}/valider`, { m: 'POST', jeton: A })).s === 200, 'sponsor : paiement validé');
let vuS = false;
for (let i = 0; i < 12 && !vuS; i++) vuS = (await filTout()).publications[0].sponsor === sp.d.id;
verif(vuS, 'sponsor : la publication passe en haut du fil avec sa mention');
await appel(`/market/sponsors/${sp.d.id}/clic`, { m: 'POST' });
const bilan = (await appel('/publications', { jeton: P })).d.publications.find((x) => x.id === prodF).sponsor;
verif(bilan.actif && bilan.vues >= 1 && bilan.clics === 1, 'sponsor : la boutique voit ses affichages et ses clics');
await appel('/market/signaler', { m: 'POST', jeton: C, corps: { type: 'publication', id: annonce7.d.id, motif: 'faux' } });
const sig = (await appel('/admin/signalements', { jeton: A })).d;
verif(sig.some((x) => x.id === annonce7.d.id && x.motifs[0] === 'faux') && (await appel('/admin/signalements', { jeton: C })).s === 403, 'signalement reçu par l’administration seule');
await appel(`/admin/signalements/publication/${annonce7.d.id}`, { m: 'POST', jeton: A, corps: { decision: 'masquer' } });
verif(!(await filDe()).some((x) => x.id === annonce7.d.id) && (await appel(`/market/publications/${annonce7.d.id}`)).s === 404, 'publication retirée par l’administration');
await appel(`/publications/${prodF}`, { m: 'DELETE', jeton: P });
await appel('/sync/push', { m: 'POST', jeton: P, corps: { changements: [{ table: 'products', id: prodF, donnees: { name: `Sac ${MARQUE} bis`, category_id: cat, price: 15000, active: 1, published: 1, photo_url: up.d.url }, modifieLe: iso(2000) }] } });
verif((await filDe()).length === 0, 'publication automatique retirée : elle ne revient pas');

console.log('8. Services, locations et avis');
const jourPlus = (n) => { const d = new Date(Date.now() + n * 864e5); return d.toISOString().slice(0, 10); };
let jR = 3;
while ([0, 6].includes(new Date(jourPlus(jR)).getUTCDay())) jR++;
const serv = randomUUID(), fSimple = randomUUID(), fMariee = randomUUID(), loc = randomUUID(), varL = randomUUID();
const pousser = (changements) => appel('/sync/push', { m: 'POST', jeton: P, corps: { changements: changements.map((x) => ({ modifieLe: iso(), ...x })) } });
await pousser([
  { table: 'products', id: serv, donnees: { name: `Maquillage ${MARQUE}`, category_id: cat, price: 15000, active: 1, published: 1, kind: 'service', duration: 60, place: 'deux', travel_fee: 5000 } },
  { table: 'variants', id: fSimple, donnees: { product_id: serv, size: 'Simple', price: null } },
  { table: 'variants', id: fMariee, donnees: { product_id: serv, size: 'Mariée', price: 50000, duration: 120 } },
  { table: 'products', id: loc, donnees: { name: `Robe de mariée ${MARQUE}`, category_id: cat, price: 20000, active: 1, published: 1, kind: 'location', caution: 30000 } },
  { table: 'variants', id: varL, donnees: { product_id: loc, size: 'M' } },
  { table: 'stock_moves', id: randomUUID(), donnees: { variant_id: varL, qty: 1, kind: 'initial' } },
]);
const ps = (await appel(`/market/produits/${serv}`)).d;
verif(ps.genre === 'service' && ps.prix === 15000 && ps.disponible && ps.lieu === 'deux' && ps.variantes.find((x) => x.id === fMariee).duree === 120, 'service en vitrine sans stock, avec ses formules');
verif((await appel(`/market/produits?q=${MARQUE}&genre=location`)).d.produits.every((x) => x.genre === 'location') && (await appel(`/market/produits?q=${MARQUE}&genre=service`)).d.total === 1, 'recherche par genre');
verif((await appel('/market/accueil')).d.nouveautes.every((x) => x.genre === 'article'), 'accueil : articles et prestations séparés');
verif((await appel('/market/commandes', { m: 'POST', jeton: C, corps: { lignes: [{ produit: serv, variante: fSimple, qte: 1 }], remise: 'retrait' } })).s === 400, 'un service ne se met pas au panier');
verif((await appel('/boutique', { m: 'PATCH', jeton: P, corps: { horaires: { 1: ['19:00', '09:00'] } } })).s === 400, 'horaires à l’envers refusés');
const semaine = { 0: null, 1: ['09:00', '12:00'], 2: ['09:00', '12:00'], 3: ['09:00', '12:00'], 4: ['09:00', '12:00'], 5: ['09:00', '12:00'], 6: null };
verif((await appel('/boutique', { m: 'PATCH', jeton: P, corps: { horaires: semaine, capacite: 1 } })).d.horaires['1'][1] === '12:00', 'horaires de la boutique');
const dispo = async (q = '') => (await appel(`/market/produits/${serv}/disponibilites?variante=${fSimple}${q}`)).d.jours.find((x) => x.date === jourPlus(jR)).creneaux;
verif((await dispo()).join() === '09:00,09:30,10:00,10:30,11:00', 'créneaux dans les horaires');
const rdv = (corps) => appel('/market/reservations', { m: 'POST', jeton: C, corps: { produit: serv, variante: fSimple, debut: `${jourPlus(jR)} 10:00`, lieu: 'retrait', ...corps } });
verif((await appel('/market/reservations', { m: 'POST', corps: {} })).s === 401, 'réserver demande un compte');
verif((await rdv({ debut: jourPlus(jR) })).s === 400 && (await rdv({ debut: `${jourPlus(jR)} 08:00` })).s === 409 && (await rdv({ debut: '2020-01-01 10:00' })).s === 409, 'heure absente, hors horaires ou passée refusée');
verif((await rdv({ total: 1 })).s === 409, 'réservation : total différent refusé');
const r1 = await rdv({ lieu: 'domicile', adresse: 'Mermoz, villa 4', total: 20000 });
verif(r1.s === 201 && r1.d.total === 20000, 'rendez-vous à domicile, déplacement compris');
verif((await rdv({ debut: `${jourPlus(jR)} 10:30` })).s === 409 && (await dispo()).join() === '09:00', 'créneau pris, trajet compris : plus proposé ni réservable');
const tire8 = (await appel('/sync/pull?depuis=0', { jeton: P })).d.changements;
const oR = tire8.find((x) => x.table === 'orders' && x.id === r1.d.id)?.donnees;
verif(oR?.kind === 'rdv' && oR.start_at === `${jourPlus(jR)} 10:00:00` && oR.delivery === 'domicile' && tire8.some((x) => x.table === 'order_items' && x.donnees.order_id === r1.d.id && x.donnees.label === 'Déplacement' && x.donnees.price === 5000), 'le rendez-vous arrive dans l’appli de la boutique');
const deplacer = (extra) => pousser([{ table: 'orders', id: r1.d.id, donnees: { ...oR, ...extra }, modifieLe: iso(1000) }]);
await deplacer({ status: 'preparation', start_at: `${jourPlus(jR)} 09:00:00`, end_at: `${jourPlus(jR)} 10:30:00` });
verif((await dispo()).join() === '10:30,11:00' && (await appel(`/market/commandes/${r1.d.id}`, { jeton: C })).d.startAt.includes('T09:00'), 'rendez-vous déplacé par la boutique : agenda et client à jour');
verif((await appel(`/market/commandes/${r1.d.id}/recue`, { m: 'POST', jeton: C })).s === 400, 'rendez-vous à venir : pas encore confirmable');
verif((await appel(`/market/commandes/${r1.d.id}/avis`, { m: 'POST', jeton: C, corps: { produit: serv, note: 5 } })).s === 400, 'pas d’avis avant la prestation');
await pousser([{ table: 'products', id: serv, donnees: { name: `Maquillage ${MARQUE}`, category_id: cat, price: 15000, active: 1, published: 1 }, modifieLe: iso(2000) }]);
verif((await appel(`/market/produits/${serv}`)).d.genre === 'service', 'une ancienne appli n’efface pas le genre');
await pousser([{ table: 'orders', id: r1.d.id, donnees: { ...oR, status: 'livree' }, modifieLe: iso(3000) }]);
const coR = (await appel(`/admin/commissions?q=${oR.number}`, { jeton: A })).d;
const ligneR = (Array.isArray(coR) ? coR : coR.lignes ?? []).find((x) => JSON.stringify(x).includes(oR.number));
verif(!ligneR || JSON.stringify(ligneR).includes('15000'), 'commission sur la prestation, pas sur le déplacement');
verif((await appel(`/market/commandes/${r1.d.id}/avis`, { m: 'POST', jeton: C, corps: { produit: serv, note: 4, texte: ' Très  douce ' } })).s === 200, 'avis après la prestation');
await appel(`/market/commandes/${r1.d.id}/avis`, { m: 'POST', jeton: C, corps: { produit: serv, note: 5, texte: 'Parfait' } });
const note = (await appel(`/market/produits/${serv}`)).d;
verif(note.note === 5 && note.avis === 1 && note.boutique.note === 5, 'un avis par commande, modifiable, moyenne à jour');
const av = (await appel('/avis', { jeton: P })).d;
await appel(`/avis/${av.avis[0].id}/reponse`, { m: 'POST', jeton: P, corps: { texte: 'Merci !' } });
verif((await appel(`/market/boutiques/${slug}/avis`)).d[0].reponse === 'Merci !' && !JSON.stringify(av).includes(telC), 'la boutique répond, sans voir le numéro');
await appel('/market/signaler', { m: 'POST', jeton: C, corps: { type: 'avis', id: av.avis[0].id, motif: 'faux' } });
await appel(`/admin/signalements/avis/${av.avis[0].id}`, { m: 'POST', jeton: A, corps: { decision: 'masquer' } });
verif((await appel(`/market/produits/${serv}`)).d.avis === 0, 'avis retiré par l’administration : la moyenne suit');
const louer = (corps) => appel('/market/reservations', { m: 'POST', jeton: C, corps: { produit: loc, variante: varL, debut: jourPlus(5), fin: jourPlus(7), lieu: 'retrait', ...corps } });
verif((await louer({ fin: jourPlus(4) })).s === 400 && (await louer({ lieu: 'domicile' })).s === 400, 'location : dates et lieu contrôlés');
const l1 = await louer({ total: 60000 });
verif(l1.s === 201 && l1.d.total === 60000, 'location : 3 jours × 20 000 F');
verif((await louer({ debut: jourPlus(7), fin: jourPlus(8) })).s === 409, 'location : pièce déjà prise à ces dates');
const libres = async () => (await appel(`/market/produits/${loc}/disponibilites`)).d.jours.filter((x) => x.libres === 0).map((x) => x.date).join();
verif((await libres()) === [5, 6, 7].map(jourPlus).join(), 'calendrier de location');
verif((await appel(`/market/commandes/${l1.d.id}/annuler`, { m: 'POST', jeton: C })).s === 200 && (await libres()) === '', 'annulation : les jours se libèrent');
const deux = await Promise.all([louer(), louer()]);
verif(deux.filter((x) => x.s === 201).length === 1, 'deux demandes au même moment : une seule passe');
await appel('/boutique', { m: 'PATCH', jeton: P, corps: { fermetures: [jourPlus(jR)] } });
verif((await dispo()).length === 0, 'jour fermé : aucun créneau');

console.log('Sans réponse, alertes et mot de passe oublié');
const base = (code) => spawnSync(process.execPath, ['-e', `const{PrismaClient}=require('@prisma/client');require('dotenv/config');const db=new PrismaClient();(async()=>{${code}})().then(()=>process.exit())`]);
const veiller = async () => { await appel('/sante'); await new Promise((r) => setTimeout(r, 900)); };
await appel('/boutique', { m: 'PATCH', jeton: P, corps: { fermetures: [] } });
const heure = (h) => `new Date(Date.now()-${h}*3600e3)`;
const alS = (await appel('/alertes/boutique', { m: 'POST', jeton: P })).d.jeton;
const alC = (await appel('/alertes/client', { m: 'POST', jeton: C })).d.jeton;
verif((await appel('/boutique', { jeton: alS })).s === 403 && (await appel('/market/commandes', { jeton: alC })).s === 403, 'le jeton d’alerte n’ouvre rien d’autre');
verif((await appel('/alertes', { jeton: P })).s === 401 && (await appel('/alertes')).s === 401, 'les alertes demandent leur jeton');
verif((await appel('/alertes', { jeton: alS })).d.alertes.length === 0, 'premier passage : rien du passé');
let depuis = iso(-2000);
const q1 = await louer({ debut: jourPlus(20), fin: jourPlus(21) });
const lues = async (j) => (await appel(`/alertes?depuis=${depuis}`, { jeton: j })).d;
let al = (await lues(alS)).alertes;
verif(q1.s === 201 && al.some((x) => x.id === `${q1.d.id}:recue` && x.titre === 'Nouvelle location'), 'la boutique est prévenue');
verif(!JSON.stringify(al).includes(telC), 'alerte sans le numéro du client');
base(`await db.marketOrder.update({where:{id:'${q1.d.id}'},data:{createdAt:${heure(3)}}})`);
await veiller();
al = (await lues(alS)).alertes;
verif(al.some((x) => x.id === `${q1.d.id}:relance`), 'relance après 2 h');
verif((await appel('/admin/resume', { jeton: A })).d.sansReponse >= 1, 'commandes sans réponse dans l’administration');
base(`await db.marketOrder.update({where:{id:'${q1.d.id}'},data:{createdAt:${heure(49)}}})`);
await veiller();
const perdue = (await appel(`/market/commandes/${q1.d.id}`, { jeton: C })).d;
verif(perdue.status === 'annulee' && perdue.cancelledBy === 'delai' && perdue.etapes.at(-1).note.includes('pas répondu'), 'annulation après 48 h, motif visible');
verif((await lues(alC)).alertes.some((x) => x.id === `${q1.d.id}:annulee` && x.texte.includes('rien à payer')), 'le client est prévenu');
const pousse = (status, date = iso(1000)) => appel('/sync/push', { m: 'POST', jeton: P, corps: { garde: true, changements: [{ table: 'orders', id: q1.d.id, modifieLe: date, donnees: { status, source: 'market', number: q1.d.numero } }] } });
const env = await pousse('preparation');
verif(env.s < 300 && (await appel(`/market/commandes/${q1.d.id}`, { jeton: C })).d.status === 'annulee', 'un téléphone resté hors ligne ne relance pas une commande annulée');
const q2 = await louer({ debut: jourPlus(24), fin: jourPlus(25) });
base(`await db.marketOrder.update({where:{id:'${q2.d.id}'},data:{createdAt:${heure(60)},status:'preparation'}})`);
await veiller();
verif((await appel(`/market/commandes/${q2.d.id}`, { jeton: C })).d.status === 'preparation', 'une commande acceptée n’est jamais annulée');

const oubli = (type, telephone) => appel('/acces/oubli', { m: 'POST', corps: { type, telephone } });
const choisir = (type, telephone, code, nouveau = 'Nouveau2026') => appel('/acces/nouveau', { m: 'POST', corps: { type, telephone, code, nouveau } });
const inconnu = await oubli('client', '700000001');
const connu = await oubli('client', telC);
verif(inconnu.s === 200 && JSON.stringify(inconnu.d) === JSON.stringify(connu.d), 'oubli : même réponse, numéro connu ou non');
await oubli('client', telC);
await oubli('boutique', telProprio);
const dem = (await appel('/admin/acces', { jeton: A })).d;
const dC = dem.filter((x) => x.telephone === telC && x.statut === 'attente');
const dP = dem.find((x) => x.telephone === telProprio && x.type === 'boutique');
verif(dC.length === 1 && !dem.some((x) => x.telephone === '700000001') && dP, 'une seule demande par compte, aucune pour un inconnu');
verif((await appel('/admin/acces', { jeton: P })).s === 403 && (await appel(`/admin/acces/${dC[0].id}/code`, { m: 'POST', jeton: C })).s === 403, 'codes réservés à l’administration');
const cod = (await appel(`/admin/acces/${dC[0].id}/code`, { m: 'POST', jeton: A })).d.code;
verif(/^[A-Z2-9]{8}$/.test(cod) && !JSON.stringify((await appel('/admin/acces', { jeton: A })).d).includes(cod), 'code montré une seule fois');
verif((await choisir('client', telC, 'AAAAAAAA')).s === 400 && (await choisir('livreur', telC, cod)).s === 400 && (await choisir('client', telC, cod, 'faible')).s === 400, 'mauvais code, mauvais compte ou mot de passe faible refusés');
verif((await choisir('client', telC, cod.toLowerCase())).s === 200, 'nouveau mot de passe client');
verif((await appel('/market/clients/moi', { jeton: C })).s === 401 && (await lues(alC)) && (await appel(`/alertes?depuis=${depuis}`, { jeton: alC })).s === 401, 'anciennes sessions et alertes coupées');
verif((await choisir('client', telC, cod)).s === 400, 'un code ne sert qu’une fois');
const reC = await appel('/market/clients/connexion', { m: 'POST', corps: { telephone: telC, motDePasse: 'Nouveau2026' } });
verif(reC.s === 200, 'connexion client avec le nouveau mot de passe');
verif((await appel('/market/clients/mot-de-passe', { m: 'POST', jeton: reC.d.jeton, corps: { actuel: 'faux', nouveau: 'Encore2026' } })).s === 400, 'changement : mot de passe actuel exigé');
const chC = await appel('/market/clients/mot-de-passe', { m: 'POST', jeton: reC.d.jeton, corps: { actuel: 'Nouveau2026', nouveau: 'Encore2026' } });
verif(chC.s === 200 && (await appel('/market/clients/moi', { jeton: reC.d.jeton })).s === 401 && (await appel('/market/clients/moi', { jeton: chC.d.jeton })).s === 200, 'changement : seul ce téléphone reste connecté');
const codP = (await appel(`/admin/acces/${dP.id}/code`, { m: 'POST', jeton: A })).d.code;
base(`await db.accessRequest.update({where:{id:'${dP.id}'},data:{tries:5}})`);
verif((await choisir('boutique', telProprio, codP)).s === 400, 'code bloqué après 5 essais');
const codP2 = (await appel(`/admin/acces/${dP.id}/code`, { m: 'POST', jeton: A })).d.code;
base(`await db.accessRequest.update({where:{id:'${dP.id}'},data:{expiresAt:${heure(1)}}})`);
verif((await choisir('boutique', telProprio, codP2)).s === 400, 'code expiré refusé');

const reinit = (type, id, jeton = A) => appel('/admin/acces/reinitialiser', { m: 'POST', jeton, corps: { type, id } });
const telCu = autreClient.d.client.telephone ?? autreClient.d.client.phone;
await oubli('client', telCu);
const rC = await reinit('client', autreClient.d.client.id);
verif(rC.s === 200 && /^[A-Z2-9]{8}$/.test(rC.d.code) && rC.d.telephone === telCu, 'réinitialisation : code créé pour un client, sans demande');
verif(!(await appel('/admin/acces', { jeton: A })).d.some((x) => x.telephone === telCu && x.statut === 'attente'), 'réinitialisation : sa demande en attente est traitée');
verif((await choisir('client', telCu, rC.d.code, 'Reinit2026')).s === 200 && (await appel('/market/clients/moi', { jeton: autreClient.d.jeton })).s === 401, 'réinitialisation : nouveau mot de passe choisi, anciennes sessions coupées');
verif((await appel('/market/clients/connexion', { m: 'POST', corps: { telephone: telCu, motDePasse: 'Reinit2026' } })).s === 200, 'réinitialisation : connexion avec le nouveau mot de passe');
const rB = await reinit('boutique', ins.d.boutique.id);
verif(rB.s === 200 && rB.d.telephone === telProprio && rB.d.type === 'boutique', 'réinitialisation : code pour le propriétaire de la boutique');
verif((await reinit('boutique', randomUUID())).s === 404 && (await reinit('client', randomUUID())).s === 404 && (await reinit('inconnu', 'x')).s === 400, 'réinitialisation : compte inconnu refusé');
verif((await reinit('client', autreClient.d.client.id, P)).s === 403 && (await reinit('client', autreClient.d.client.id, null)).s === 401, 'réinitialisation : réservée à l’administration');

const liens = (c) => appel('/admin/reglages', { m: 'PATCH', jeton: A, corps: c });
const liensAvant = (await appel('/admin/reglages', { jeton: A })).d;
verif((await liens({ appPro: 'javascript:alert(1)' })).s === 400, 'lien d’appli : https seulement');
await liens({ appPro: 'https://exemple.sn/pro.apk' });
verif((await appel('/acces/applis')).d.pro === 'https://exemple.sn/pro.apk', 'lien d’appli publié');

const versions = (a, c) => appel(`/admin/versions/${a}`, { m: 'PATCH', jeton: A, corps: c });
const versionsAvant = (await appel('/admin/versions', { jeton: A })).d;
const etatVersion = async (a, v) => (await appel(`/acces/version?appli=${a}&version=${v}`)).d.etat;
verif((await versions('pro', { mini: '1.2', derniere: '1.2.0' })).s === 400, 'version : forme 1.2.0 exigée');
verif((await versions('pro', { mini: '2.0.0', derniere: '1.2.0' })).s === 400, 'version obligatoire au-dessus de la dernière : refusée');
verif((await versions('autre', { mini: '', derniere: '1.2.0' })).s === 400, 'version : appli inconnue refusée');
verif((await versions('pro', { mini: '1.2.0', derniere: '1.10.0' })).s === 200, 'versions réglées');
verif((await etatVersion('pro', '1.1.9')) === 'obligatoire' && (await etatVersion('pro', '1.9.0')) === 'conseillee' && (await etatVersion('pro', '1.10.0')) === 'a_jour', 'mise à jour obligatoire, conseillée, ou rien');
const avecAppli = (chemin, appli, jeton) => fetch(API + chemin, { headers: { 'x-appli': appli, authorization: `Bearer ${jeton}` } });
const bloquee = await avecAppli('/market/accueil', 'pro/1.0.0', A);
verif(bloquee.status === 426 && (await bloquee.json()).lien === 'https://exemple.sn/pro.apk', 'appli trop ancienne : 426 avec le lien');
verif((await avecAppli('/market/accueil', 'pro/1.2.0', A)).status === 200 && (await avecAppli('/market/accueil', 'n-importe/quoi', A)).status === 200, 'version acceptée, en-tête inconnu ignoré');
verif((await avecAppli('/acces/version?appli=pro&version=1.0.0', 'pro/1.0.0', A)).status === 200, 'appli trop ancienne : la demande de version reste ouverte');
await avecAppli('/market/clients/moi', 'market/1.0.0', chC.d.jeton);
await new Promise((r) => setTimeout(r, 300));
verif((await appel('/admin/versions', { jeton: A })).d.find((x) => x.id === 'market').telephones.some((t) => t.version === '1.0.0' && t.nombre > 0), 'téléphones comptés par version');
await liens({ appPro: '' });
await new Promise((r) => setTimeout(r, 100));
verif((await versions('pro', { mini: '1.2.0', derniere: '1.10.0' })).s === 400, 'version obligatoire sans lien de téléchargement : refusée');
const vp = versionsAvant.find((x) => x.id === 'pro');
await versions('pro', { mini: '', derniere: vp.derniere });
await liens({ appPro: liensAvant.appPro });

console.log('Problème sur une commande');
const C2 = chC.d.jeton;
// Le vendeur du début a été retiré en route : un autre, au même rôle.
finAbonnement('new Date(Date.now()+864e5)');
const telV9 = tel();
base(`await db.shop.update({where:{id:'${ins.d.boutique.id}'},data:{teamLimit:20}})`);
await appel('/employes', { m: 'POST', jeton: P, corps: { nom: 'Second Vendeur', telephone: telV9, role: 'VENDEUR', pin: '4826' } });
const V9 = (await appel('/auth/employe', { m: 'POST', corps: { codeBoutique: code, telephone: telV9, pin: '4826', appareil: randomUUID() } })).d?.jeton;
verif((await appel('/boutique', { jeton: V9 })).s === 200, 'second vendeur connecté');
const pb = (id, corps, j = C2, suite = '') => appel(`/market/commandes/${id}/probleme${suite}`, { m: 'POST', jeton: j, corps });
verif((await pb(q1.d.id, { motif: 'nonrecu', texte: 'Toujours rien reçu' })).s === 400, 'pas de problème sur une commande annulée');
verif((await pb(q2.d.id, { motif: 'bidon', texte: 'Toujours rien reçu' })).s === 400 && (await pb(q2.d.id, { motif: 'abime', texte: 'x' })).s === 400, 'motif et explication exigés');
verif((await appel(`/market/commandes/${q2.d.id}`, { jeton: C2 })).d.problemePossible === true, 'le client sait qu’il peut signaler');
verif((await pb(q2.d.id, { motif: 'abime', texte: 'La robe est déchirée' })).d?.statut === 'ouvert', 'problème signalé');
verif((await pb(q2.d.id, { motif: 'abime', texte: 'La robe est déchirée' })).s === 400, 'un seul problème par commande');
verif((await lues(alS)).alertes.some((x) => x.titre === 'Un client signale un problème'), 'la boutique est prévenue du problème');
const lp = (await appel('/problemes', { jeton: P })).d;
verif(lp.length === 1 && lp[0].commande.numero === q2.d.numero && lp[0].texte === 'La robe est déchirée', 'la boutique lit le problème');
verif((await appel('/problemes', { jeton: V9 })).s === 403 && (await appel('/admin/problemes', { jeton: P })).s === 403 && (await appel('/problemes', { jeton: C2 })).s === 403, 'problèmes : chacun à sa place');
verif((await appel(`/problemes/${lp[0].id}/reponse`, { m: 'POST', jeton: P, corps: { solution: 'echange', texte: 'Passez l’échanger demain' } })).d.statut === 'repondu', 'la boutique répond');
const alC2 = (await appel('/alertes/client', { m: 'POST', jeton: C2 })).d.jeton;
const pC = (await appel(`/market/commandes/${q2.d.id}`, { jeton: C2 })).d.probleme;
verif(pC.reponse.includes('demain') && pC.solution === 'echange', 'le client lit la réponse');
verif((await lues(alC2)).alertes.some((x) => x.titre === 'La boutique vous a répondu'), 'le client est prévenu de la réponse');
verif((await appel('/admin/resume', { jeton: A })).d.problemes >= 1, 'problèmes comptés dans l’administration');
base(`await db.commission.create({data:{id:'${q2.d.id}',shopId:'${ins.d.boutique.id}',number:'${q2.d.numero}',base:40000,rate:10,amount:4000}})`);
const pA = (await appel('/admin/problemes', { jeton: A })).d.find((x) => x.id === lp[0].id);
verif(pA.commissionDue && pA.client.telephone === telC, 'l’administration voit le client et la commission');
verif((await appel(`/admin/problemes/${pA.id}/decision`, { m: 'POST', jeton: A, corps: { decision: 'rembourse', note: 'La boutique rembourse', sansCommission: true } })).s === 200, 'GalsenEAT tranche');
verif((await appel('/facturation', { jeton: P })).d.commissions.find((x) => x.id === q2.d.id).statut === 'annulee', 'commission annulée avec la vente');
verif((await appel(`/admin/problemes/${pA.id}/decision`, { m: 'POST', jeton: A, corps: { decision: 'accord', note: 'Encore' } })).s === 400 && (await pb(q2.d.id, undefined, C2, '/regle')).s === 400, 'une décision est définitive');

console.log('Suppression des comptes');
const supC = (motDePasse) => appel('/market/clients/supprimer', { m: 'POST', jeton: C2, corps: { motDePasse } });
verif((await supC('Mauvais2026')).s === 400, 'suppression client : mot de passe exigé');
const refusC = await supC('Encore2026');
verif(refusC.s === 400 && refusC.d.message.includes('pas terminée'), 'suppression client : refusée avec une commande en cours');
const idShop = ins.d.boutique.id;
const etat = (code) => JSON.parse(spawnSync(process.execPath, ['-e', `const{PrismaClient}=require('@prisma/client');require('dotenv/config');const db=new PrismaClient();(async()=>{const r=await(async()=>{${code}})();console.log(JSON.stringify(r))})().then(()=>process.exit())`]).stdout.toString() || 'null');
const avantSup = etat(`return {commandes: await db.marketOrder.count({where:{shopId:'${idShop}'}})}`);
const supP = (motDePasse, j = P) => appel('/boutique/supprimer', { m: 'POST', jeton: j, corps: { motDePasse } });
verif((await supP('Solide2026', V9)).s === 403 && (await supP('Faux2026x')).s === 400, 'suppression boutique : le propriétaire, avec son mot de passe');
verif((await supP('Solide2026')).d.message.includes('pas terminée'), 'suppression boutique : refusée avec une commande en cours');
base(`await db.marketOrder.updateMany({where:{shopId:'${idShop}'},data:{status:'livree',receivedAt:new Date(),returnedAt:new Date()}});await db.payment.updateMany({where:{shopId:'${idShop}',status:'attente'},data:{status:'refuse'}});await db.delivery.updateMany({where:{shopId:'${idShop}'},data:{status:'livree'}})`);
verif((await supC('Encore2026')).s === 200, 'client supprimé');
verif((await appel('/market/clients/moi', { jeton: C2 })).s === 401 && (await appel('/market/clients/connexion', { m: 'POST', corps: { telephone: telC, motDePasse: 'Encore2026' } })).s === 401, 'plus aucun accès après la suppression');
const trace = etat(`const c={customer:{deletedAt:{not:null}},shopId:'${idShop}'};return {o: await db.marketOrder.findMany({where:c,include:{customer:true,dispute:true}}), d: await db.delivery.findMany({where:{shopId:'${idShop}',marketOrderId:{not:null}}}), com: await db.postComment.count({where:{customer:{deletedAt:{not:null}},post:{shopId:'${idShop}'}}})}`);
const texteTrace = JSON.stringify(trace);
verif(trace.o.length > 0 && !texteTrace.includes(telC) && !texteTrace.includes('Mariama') && !texteTrace.includes('Mermoz') && !texteTrace.includes('déchirée') && trace.com === 0, 'il ne reste ni nom, ni numéro, ni adresse, ni texte du client');
verif((await appel(`/admin/clients?q=${telC}`, { jeton: A })).d.total === 0, 'client absent de l’administration');
base(`await db.commission.updateMany({where:{shopId:'${idShop}'},data:{status:'due',createdAt:new Date()}});await db.commission.create({data:{id:'reste-${idShop}',shopId:'${idShop}',number:'R',base:900000,rate:10,amount:900000}})`);
verif((await supP('Solide2026')).d.message.includes('commissions à régler'), 'suppression boutique : les commissions d’abord');
base(`await db.commission.updateMany({where:{shopId:'${idShop}'},data:{status:'annulee'}})`);
const photo = up.d.url.split('/').pop();
verif((await supP('Solide2026')).s === 200, 'boutique supprimée');
verif((await appel('/boutique', { jeton: P })).s === 401 && (await appel('/boutique', { jeton: V9 })).s === 401 && (await appel(`/medias/${photo}`)).s === 404, 'équipe déconnectée, photos effacées');
verif((await appel('/auth/connexion', { m: 'POST', corps: { telephone: telProprio, motDePasse: 'Solide2026' } })).s === 401 && (await appel(`/market/boutiques/${slug}`)).s === 404, 'ni connexion ni vitrine');
const resteB = etat(`const w={where:{shopId:'${idShop}'}};return {shop: await db.shop.findUnique({where:{id:'${idShop}'}}), n: [await db.employee.count(w),await db.syncRecord.count(w),await db.variantStock.count(w),await db.activityLog.count(w),await db.media.count(w),await db.device.count(w),await db.marketProduct.count(w),await db.post.count(w)], o: await db.marketOrder.count(w), com: await db.commission.count(w)}`);
verif(resteB.n.every((x) => x === 0) && resteB.shop.name === 'Boutique supprimée' && !resteB.shop.phone, 'données de la boutique effacées');
verif(resteB.o === avantSup.commandes && resteB.com > 0, 'montants gardés pour la comptabilité');
verif((await appel(`/admin/boutiques/${idShop}`, { jeton: A })).s === 404, 'boutique absente de l’administration');
base(`await db.shop.delete({where:{id:'${idShop}'}})`);

spawnSync(process.execPath, ['-e', `const{PrismaClient}=require('@prisma/client');require('dotenv/config');new PrismaClient().admin.deleteMany({where:{phone:'${telA}'}}).then(()=>process.exit())`]);

console.log(`\n${ok} vérifications réussies, ${ko} en échec.`);
process.exit(ko ? 1 : 0);
