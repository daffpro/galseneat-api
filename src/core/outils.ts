import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import { randomInt } from 'crypto';

/** Téléphone sénégalais normalisé : 9 chiffres (77 123 45 67 → 771234567). Accepte +221 / 00221. */
export function telephone(brut: string): string {
  let t = String(brut ?? '').replace(/\D/g, '');
  if (t.startsWith('00221')) t = t.slice(5);
  else if (t.startsWith('221') && t.length === 12) t = t.slice(3);
  if (!/^\d{9}$/.test(t)) throw new BadRequestException('Numéro de téléphone invalide (9 chiffres)');
  return t;
}

/** Mot de passe : 8 caractères minimum, au moins une lettre et un chiffre. */
export function verifierMotDePasse(m: string) {
  if (typeof m !== 'string' || m.length < 8 || !/[A-Za-z]/.test(m) || !/\d/.test(m)) {
    throw new BadRequestException('Mot de passe : 8 caractères minimum, avec au moins une lettre et un chiffre');
  }
}

/** PIN : 4 à 6 chiffres, pas une suite évidente. */
export function verifierPin(p: string) {
  if (!/^\d{4,6}$/.test(String(p))) throw new BadRequestException('Le code PIN doit avoir 4 à 6 chiffres');
  if (/^(\d)\1+$/.test(p) || '0123456789'.includes(p) || '9876543210'.includes(p)) throw new BadRequestException('Code PIN trop simple');
}

/** Code lisible sans caractères ambigus (pas de 0/O ni 1/I). */
export function codeAleatoire(n: number, alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789') {
  return Array.from({ length: n }, () => alphabet[randomInt(alphabet.length)]).join('');
}

/** Adresse d'une photo déposée chez nous, ou null : jamais une image d'un autre site, qui pisterait les clients. */
export function photoHebergee(url: unknown): string | null {
  const id = typeof url === 'string' ? /\/api\/medias\/([0-9a-f-]{36})$/.exec(url)?.[1] : undefined;
  return id ? `${(process.env.PUBLIC_URL ?? '').replace(/\/$/, '')}/api/medias/${id}` : null;
}

/** Texte de recherche : minuscules, sans accents. */
export const sansAccents = (t: string) => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/** Date et heure au format de l'appli (Dakar = UTC toute l'année). */
export const dakar = (d = new Date()) => d.toISOString().slice(0, 19).replace('T', ' ');

export function slugifier(s: string) {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'boutique';
}

/** Blocage progressif après plusieurs échecs (5 essais, puis 15 min). */
export const ESSAIS_MAX = 5;
export const BLOCAGE_MS = 15 * 60 * 1000;
export function verifierBlocage(lockedUntil: Date | null | undefined) {
  if (lockedUntil && lockedUntil.getTime() > Date.now()) {
    const min = Math.ceil((lockedUntil.getTime() - Date.now()) / 60000);
    throw new HttpException(`Trop d'essais. Réessayez dans ${min} min.`, HttpStatus.TOO_MANY_REQUESTS);
  }
}

export function json<T>(s: string | null | undefined, defaut: T): T {
  try {
    return s ? (JSON.parse(s) as T) : defaut;
  } catch {
    return defaut;
  }
}
