/** Rôles, droits et tables synchronisées : toutes les règles d'accès au même endroit. */

export type Role = 'PROPRIETAIRE' | 'GERANT' | 'VENDEUR';
export const ROLES: Role[] = ['PROPRIETAIRE', 'GERANT', 'VENDEUR'];

/** Tables de l'appli métier acceptées par la synchronisation (liste blanche). */
export const TABLES = [
  'settings', 'categories', 'products', 'variants', 'customers', 'suppliers',
  'sales', 'sale_items', 'returns', 'return_items', 'orders', 'order_items', 'order_events',
  'purchases', 'purchase_items', 'expenses', 'payments', 'supplier_payments', 'stock_moves',
  // Foires et événements, paiements échelonnés, tontines (03/12/2026)
  'events', 'event_items', 'installments', 'tontines', 'tontine_members', 'tontine_contributions', 'tontine_payouts',
] as const;
export type Table = (typeof TABLES)[number];

/** Tables où l'on ne fait qu'ajouter : une ligne déjà reçue n'est jamais réécrite (pas de conflit possible). */
export const AJOUT_SEUL = new Set<Table>([
  'sale_items', 'return_items', 'order_items', 'order_events', 'purchase_items', 'payments', 'supplier_payments', 'stock_moves',
  'tontine_contributions', 'tontine_payouts',
]);
// (Les échéances ne sont pas en ajout seul : un échéancier sans règlement peut être refait par le gérant.)

/** Ce qu'un vendeur peut écrire. Le reste (catalogue, achats, dépenses, réglages) est réservé au gérant et au propriétaire. */
export const ECRITURE_VENDEUR = new Set<Table>([
  'customers', 'sales', 'sale_items', 'returns', 'return_items', 'orders', 'order_items', 'order_events', 'payments', 'stock_moves',
  // Le vendeur vend à la foire, propose un échéancier et encaisse les cotisations ; il ne crée ni événement ni tontine,
  // et ne remet un pot qu'en marchandise (vente à la caisse), jamais en argent.
  'installments', 'tontine_contributions', 'tontine_payouts',
]);
/** Mouvements de stock qu'un vendeur peut créer (pas d'ajustement manuel ni de réception). */
export const MOUVEMENTS_VENDEUR = new Set(['vente', 'retour']);

/** Ce qu'un vendeur ne reçoit pas (compta et achats). */
export const LECTURE_INTERDITE_VENDEUR = new Set<Table>(['expenses', 'purchases', 'purchase_items', 'supplier_payments']);

/**
 * Sans abonnement, rien n'est sauvegardé en ligne, sauf ce qu'il faut pour vendre sur la place de marché :
 * les commandes toujours, le catalogue et son stock seulement si la vitrine est ouverte.
 */
const COMMANDES = new Set(['orders', 'order_items', 'order_events']);
const CATALOGUE = new Set(['categories', 'products', 'variants', 'stock_moves']);
export const sansAbonnement = (table: string, vitrine: boolean) => COMMANDES.has(table) || (vitrine && CATALOGUE.has(table));

/** Accès que le propriétaire peut ajouter à un vendeur, un par un. Un gérant les a tous. */
export const DROITS = ['stock', 'livraisons'] as const;
export type Droit = (typeof DROITS)[number];
export const peut = (a: { role: Role; droits: string[] }, droit: Droit) => a.role !== 'VENDEUR' || a.droits.includes(droit);
/** Tables ouvertes à un vendeur qui a l'accès « stock ». */
export const ECRITURE_STOCK = new Set<Table>(['categories', 'products', 'variants', 'stock_moves']);

export const peutGerer = (role: Role) => role === 'PROPRIETAIRE' || role === 'GERANT';

/** Libellé lisible d'une écriture pour le journal. */
export function actionJournal(table: string, nouveau: boolean, supprime: boolean): string {
  const nom: Record<string, string> = {
    sales: 'vente', returns: 'retour', orders: 'commande', purchases: 'achat', expenses: 'depense', payments: 'encaissement',
    supplier_payments: 'reglement_fournisseur', stock_moves: 'stock', products: 'produit', variants: 'declinaison',
    customers: 'client', suppliers: 'fournisseur', categories: 'categorie', settings: 'reglage', order_events: 'commande_etape',
    events: 'evenement', event_items: 'evenement_article', installments: 'echeance', tontines: 'tontine',
    tontine_members: 'tontine_membre', tontine_contributions: 'cotisation', tontine_payouts: 'tontine_pot',
  };
  const n = nom[table] ?? table;
  return `${n}.${supprime ? 'supprime' : nouveau ? 'cree' : 'modifie'}`;
}
