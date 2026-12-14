import { json } from '../core/outils';
import { horaires } from '../reservation/reservation.service';

/** Champs d'une cuisine utiles pour savoir si elle prend des commandes. */
export type CuisineHoraires = { hours: string | null; closedDays: string; pausedUntil: Date | null; prepMinutes: number };

const JOURS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const hm = (d: Date) => `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
const jour = (d: Date) => d.toISOString().slice(0, 10);

/** Créneau de service du jour de `d` (Dakar = heure universelle), ou null si fermé ce jour-là. */
export function creneau(s: CuisineHoraires, d: Date): [string, string] | null {
  if (json<string[]>(s.closedDays, []).includes(jour(d))) return null;
  return horaires(s)[String(d.getUTCDay())] ?? null;
}

/** La cuisine sert-elle à cet instant ? */
export function sertA(s: CuisineHoraires, d: Date): boolean {
  if (s.pausedUntil && s.pausedUntil > d) return false;
  const c = creneau(s, d);
  return !!c && hm(d) >= c[0] && hm(d) < c[1];
}

/** État lisible pour le client : ouvert jusqu'à…, ou prochaine ouverture dans les 7 jours. */
export function etat(s: CuisineHoraires, maintenant = new Date()) {
  const enPause = !!s.pausedUntil && s.pausedUntil > maintenant;
  if (!enPause && sertA(s, maintenant)) return { ouvert: true, texte: `Ouvert jusqu’à ${creneau(s, maintenant)![1].replace(':', ' h ')}`, prochaine: null as string | null };
  for (let i = 0; i < 8; i++) {
    const d = new Date(maintenant.getTime() + i * 86400000);
    const c = creneau(s, d);
    if (!c) continue;
    const debut = new Date(`${jour(d)}T${c[0]}:00Z`);
    const fin = new Date(`${jour(d)}T${c[1]}:00Z`);
    const depart = enPause && s.pausedUntil! > debut ? s.pausedUntil! : debut;
    if (fin <= maintenant || depart >= fin) continue;
    if (depart <= maintenant) continue;
    const quand = i === 0 ? 'aujourd’hui' : i === 1 ? 'demain' : JOURS[d.getUTCDay()];
    return { ouvert: false, texte: `${enPause && i === 0 ? 'En pause' : 'Fermé'} · ouvre ${quand} à ${hm(depart).replace(':', ' h ')}`, prochaine: depart.toISOString() };
  }
  return { ouvert: false, texte: 'Fermé pour le moment', prochaine: null };
}

/** Jours de service d'un plat ; vide = tous les jours. */
export const joursDe = (days: string | null | undefined) => json<number[]>(days ?? '[]', []).filter((j) => Number.isInteger(j) && j >= 0 && j <= 6);
/** Le plat est-il au menu le jour de `d` ? */
export const auMenu = (days: string | null | undefined, d = new Date()) => {
  const j = joursDe(days);
  return !j.length || j.includes(d.getUTCDay());
};
/** Le premier moment où la commande peut être prête : maintenant + délai de préparation. */
export const plusTot = (s: CuisineHoraires, maintenant = new Date()) => new Date(maintenant.getTime() + s.prepMinutes * 60000);
export const nomJour = (j: number) => JOURS[j];
