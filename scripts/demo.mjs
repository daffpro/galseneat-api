// Remplit l'API de développement avec trois boutiques de démonstration (données FICTIVES),
// en passant par les vraies routes : inscription, photos, synchronisation, ouverture de la vitrine.
// Usage : node scripts/demo.mjs [http://127.0.0.1:3270]
import { readFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';

const BASE = process.argv[2] ?? 'http://127.0.0.1:3270';
// Garde-fou : jamais de données fictives sur la production.
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) {
  console.error(`Refusé : ${BASE} n'est pas une API locale. Les données de démonstration ne vont jamais en production.`);
  process.exit(1);
}
const API = BASE + '/api';
const PHOTOS = fileURLToPath(new URL('./photos-demo', import.meta.url));
const maintenant = () => new Date().toISOString();

async function appel(chemin, { methode = 'GET', corps, jeton, form } = {}) {
  const r = await fetch(API + chemin, {
    method: methode,
    headers: { ...(jeton ? { Authorization: `Bearer ${jeton}` } : {}), ...(form ? {} : { 'Content-Type': 'application/json' }) },
    body: form ?? (corps ? JSON.stringify(corps) : undefined),
  });
  const t = await r.text();
  const d = t ? JSON.parse(t) : null;
  if (!r.ok) throw new Error(`${methode} ${chemin} → ${r.status} ${t}`);
  return d;
}

async function photo(jeton, nom) {
  const f = new FormData();
  f.append('fichier', new Blob([readFileSync(`${PHOTOS}/${nom}.webp`)], { type: 'image/webp' }), `${nom}.webp`);
  return (await appel('/medias', { methode: 'POST', jeton, form: f })).url;
}

const BOUTIQUES = [
  {
    inscription: { boutique: 'Chez Adja Cuisine', nom: 'Adja Ndiaye', telephone: '770000101', motDePasse: 'Demo2026!', pin: '2580', profil: 'boutique', adresse: 'Liberté 6, près du rond-point', ville: 'Dakar' },
    description: 'Plats du jour cuisinés à la maison : thiéboudienne le lundi et le jeudi, yassa et caldou. Retrait de 12 h à 15 h ou livraison à Liberté et Sacré-Cœur.',
    cuisine: { horaires: { 0: null, 1: ['11:30', '21:00'], 2: ['11:30', '21:00'], 3: ['11:30', '21:00'], 4: ['11:30', '21:00'], 5: ['11:30', '21:00'], 6: ['11:30', '21:00'] }, delaiPreparation: 40, fraisLivraison: 1000, zones: ['Liberté 6', 'Sacré-Cœur', 'Mermoz', 'Sicap'], minimum: 2000 },
    categories: [['Plats du jour', 'plats', '#c0392b'], ['Plats du week-end', 'plats', '#8e2a1d'], ['Desserts', 'patisserie', '#e39a12']],
    produits: [
      ['Thiéboudienne au poisson', 0, 'Adja', 2500, 1400, 'thieboudienne', ['Assiette', 'Bol familial (4 pers.)'], [''], 20],
      ['Yassa poulet', 0, 'Adja', 2000, 1100, 'yassa-poulet', ['Assiette', 'Bol familial (4 pers.)'], [''], 15],
      ['Caldou au poisson', 0, 'Adja', 2500, 1300, 'caldou', ['Assiette'], [''], 10, [1, 3, 5]],
      ['Yassa mouton', 1, 'Adja', 3500, 2000, 'yassa-mouton', ['Assiette', 'Bol familial (4 pers.)'], [''], 8, [5, 6, 0]],
      ['Thiéboudienne de la maison', 1, 'Adja', 3000, 1600, 'thieboudienne-maison', ['Assiette'], [''], 8, [6, 0]],
      ['Cakes au chocolat (boîte de 6)', 2, 'Adja', 3000, 1500, 'cakes', [''], [''], 12],
    ],
  },
  {
    inscription: { boutique: 'Jus Bou Neex', nom: 'Khady Sarr', telephone: '780000202', motDePasse: 'Demo2026!', pin: '3691', profil: 'artisan', adresse: 'Marché Castors', ville: 'Dakar' },
    description: 'Jus naturels faits chaque matin : bissap, bouye, gingembre, ditakh. Maad et fruits de saison. Bouteilles bien fraîches.',
    cuisine: { horaires: { 0: ['08:00', '20:00'], 1: ['08:00', '20:00'], 2: ['08:00', '20:00'], 3: ['08:00', '20:00'], 4: ['08:00', '20:00'], 5: ['08:00', '20:00'], 6: ['08:00', '20:00'] }, delaiPreparation: 15, fraisLivraison: 500, zones: ['Castors', 'Grand Dakar', 'HLM', 'Dieuppeul'], minimum: 1000 },
    categories: [['Jus naturels', 'boissons', '#9b1b4b'], ['Maad & fruits', 'fruits', '#e39a12'], ['Glaces & sorbets', 'patisserie', '#d6246e']],
    produits: [
      ['Jus de bissap', 0, 'Bou Neex', 500, 200, 'bissap-cuve', ['33 cl', '1 L'], ['Nature', 'Menthe'], 30],
      ['Duo bissap & bouye', 0, 'Bou Neex', 1000, 450, 'jus-bissap-bouye', ['2 × 1 L'], [''], 12],
      ['Bissap gingembre', 0, 'Bou Neex', 600, 250, 'bissap-gingembre', ['33 cl', '1 L'], [''], 20],
      ['Jus de bouye', 0, 'Bou Neex', 700, 300, 'jus-bouye', ['33 cl', '1 L'], [''], 20],
      ['Ditakh frais', 1, 'Bou Neex', 1000, 500, 'ditakh', ['Sachet 1 kg'], [''], 10],
      ['Maad du Saloum', 1, 'Bou Neex', 1500, 800, 'maad-panier', ['Tas de 5', 'Panier'], [''], 10],
      ['Sorbet bissap', 2, 'Bou Neex', 1000, 400, 'sorbet-bissap', ['Coupe'], [''], 10],
    ],
  },
  {
    inscription: { boutique: 'Grillades Ndar Braise', nom: 'Ousmane Diop', telephone: '760000303', motDePasse: 'Demo2026!', pin: '4826', profil: 'revendeur', adresse: 'Corniche Ouest, Soumbédioune', ville: 'Dakar' },
    description: 'Poisson braisé, fruits de mer et fataya chauds, le soir de 18 h à minuit. Commande avant 21 h pour la livraison.',
    cuisine: { horaires: { 0: ['17:00', '23:59'], 1: ['17:00', '23:59'], 2: ['17:00', '23:59'], 3: ['17:00', '23:59'], 4: ['17:00', '23:59'], 5: ['17:00', '23:59'], 6: ['17:00', '23:59'] }, delaiPreparation: 45, fraisLivraison: 1500, zones: ['Soumbédioune', 'Fann', 'Médina', 'Plateau'], minimum: 3000 },
    categories: [['Poisson braisé', 'grillades', '#d35400'], ['Fataya & beignets', 'snacks', '#e39a12'], ['Plats complets', 'plats', '#0e6a2c']],
    produits: [
      ['Brochettes et poisson à la braise', 0, 'Ndar Braise', 4000, 2300, 'braise-poisson', ['Pour 1', 'Pour 2'], [''], 10],
      ['Poisson braisé et frites', 2, 'Ndar Braise', 5000, 2800, 'poisson-braise-frites', ['Plateau'], [''], 8],
      ['Riz au poisson braisé', 2, 'Ndar Braise', 3000, 1600, 'riz-poisson-braise', ['Assiette'], [''], 10],
      ['Fataya (les 5)', 1, 'Ndar Braise', 1000, 450, 'fataya', ['Les 5', 'Les 10'], ['Viande', 'Poisson'], 25],
      ['Fataya et beignets', 1, 'Ndar Braise', 1500, 700, 'fataya-beignets', ['Assortiment'], [''], 15],
    ],
  },
];

for (const b of BOUTIQUES) {
  const appareil = randomUUID();
  let session;
  try {
    session = await appel('/auth/inscription', { methode: 'POST', corps: { ...b.inscription, appareil } });
  } catch {
    session = await appel('/auth/connexion', { methode: 'POST', corps: { telephone: b.inscription.telephone, motDePasse: b.inscription.motDePasse, appareil } });
    console.log(`${b.inscription.boutique} existe déjà : ignorée`);
    continue;
  }
  const jeton = session.jeton;
  await appel('/appareils', { methode: 'POST', jeton, corps: { id: appareil, nom: 'Démo', plateforme: 'script' } });
  // Démo : mois d'essai du Pack 2 (vitrine Market, équipe, Pro web).
  await appel('/facturation/essai', { methode: 'POST', jeton });
  await appel('/boutique', { methode: 'PATCH', jeton, corps: { description: b.description, marketEnabled: true, delivery: true, pickup: true, logoUrl: null, ...b.cuisine } });
  const changements = [];
  const ajouter = (table, donnees) => { const id = randomUUID(); changements.push({ table, id, donnees, modifieLe: maintenant() }); return id; };
  const cats = b.categories.map(([name, kind, color], i) => ajouter('categories', { name, kind, color, position: i }));
  for (const [nom, cat, marque, prix, cout, img, tailles, couleurs, stock, jours = []] of b.produits) {
    const url = await photo(jeton, img);
    const pid = ajouter('products', { name: nom, category_id: cats[cat], brand: marque, price: prix, cost: cout, photo_url: url, active: 1, published: 1, days: jours, description: `${nom}, préparé par ${marque}. Photo d’illustration (Wikimedia Commons).` });
    for (const couleur of couleurs) for (const taille of tailles) {
      const vid = ajouter('variants', { product_id: pid, size: taille, color: couleur, alert: 1, price: null });
      ajouter('stock_moves', { variant_id: vid, qty: stock, kind: 'initial', ref: 'Stock de départ', date: maintenant() });
    }
  }
  const r = await appel('/sync/push', { methode: 'POST', jeton, corps: { changements } });
  console.log(`${session.boutique.name} · code ${session.boutique.code} · ${r.acceptes} lignes synchronisées`);
}
// Une cliente du Market et sa commande du midi, pour voir le parcours de bout en bout.
try {
  let cl;
  try { cl = await appel('/market/clients/inscription', { methode: 'POST', corps: { nom: 'Awa Ndoye', telephone: '770000404', motDePasse: 'Demo2026!', adresse: 'Mermoz, villa 12', ville: 'Dakar' } }); }
  catch { cl = await appel('/market/clients/connexion', { methode: 'POST', corps: { telephone: '770000404', motDePasse: 'Demo2026!' } }); }
  const produits = await appel('/market/produits?q=thi%C3%A9boudienne');
  const liste = produits.articles ?? produits.produits ?? produits;
  const thieb = liste.find((a) => a.nom === 'Thiéboudienne au poisson');
  if (thieb) {
    const v = thieb.variantes[0];
    // Cuisine fermée à l'heure du script : on commande pour une heure après la prochaine ouverture.
    const service = thieb.boutique.service;
    const heure = service?.ouvert ? undefined : service?.prochaine ? new Date(new Date(service.prochaine).getTime() + 3600000).toISOString() : undefined;
    const o = await appel('/market/commandes', { methode: 'POST', jeton: cl.jeton, corps: { lignes: [{ produit: thieb.id, variante: v.id, qte: 2 }], remise: 'livraison', adresse: 'Mermoz, villa 12', note: 'Sans piment pour le deuxième, merci', ...(heure ? { heure } : {}) } });
    console.log(`Commande Market de démo : ${(o.commandes ?? [o]).map((c) => c.number ?? c.numero ?? c.id ?? c).join(', ')} (cliente 770000404 / Demo2026!)`);
  }
} catch (e) { console.log('Commande de démo non créée :', e.message); }
console.log('\nComptes de démo : mot de passe Demo2026! (téléphones 770000101, 780000202, 760000303).');
// Administrateur de démonstration, dans la base locale seulement (page /admin du site, port 4700).
const admin = spawnSync(process.execPath, ['dist/admin/creer-admin.js'], { env: { ...process.env, ADMIN_TELEPHONE: '700000001', ADMIN_MOT_DE_PASSE: 'DemoAdmin2026' } });
console.log(admin.status === 0 ? 'Administration locale : 700000001 / DemoAdmin2026' : 'Administration non créée : lancez « npm run build » puis recommencez.');
