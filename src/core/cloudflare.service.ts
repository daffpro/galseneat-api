import { ForbiddenException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createPublicKey, KeyObject, verify, webcrypto } from 'crypto';

/** Adresse de l'équipe Cloudflare Zero Trust et étiquette (AUD) de l'application Access qui ferme l'administration. */
const EQUIPE = (process.env.CF_ACCESS_EQUIPE ?? '').trim().replace(/\/$/, '');
const AUD = (process.env.CF_ACCESS_AUD ?? '').trim();
const CLES_MS = 3_600_000;
const RELECTURE_MS = 30_000;
/** Tolérance d'horloge entre les serveurs, en secondes. */
const MARGE = 60;

interface Passe { aud?: string | string[]; iss?: string; exp?: number; nbf?: number; email?: string }
const lire = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

/**
 * Second verrou de l'administration : Cloudflare Access signe un laissez-passer pour chaque personne autorisée.
 * Une fois les deux réglages posés, aucune route d'administration ne répond sans lui, même avec le bon mot de passe.
 * https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
 */
@Injectable()
export class CloudflareService {
  private readonly log = new Logger('Cloudflare Access');
  private cles = new Map<string, KeyObject>();
  private luesA = 0;
  private essaiA = 0;
  private lecture: Promise<void> | null = null;
  readonly actif = Boolean(EQUIPE || AUD);

  constructor() {
    // Un réglage à moitié fait laisserait croire que la porte est fermée : l'API refuse de démarrer.
    if (this.actif && !(AUD.length >= 32 && /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$|^http:\/\/127\.0\.0\.1:\d+$/.test(EQUIPE))) {
      throw new Error('CF_ACCESS_EQUIPE (https://equipe.cloudflareaccess.com) et CF_ACCESS_AUD doivent être remplis tous les deux');
    }
    if (!this.actif) this.log.warn("Administration sans Cloudflare Access : seul le mot de passe la protège.");
  }

  async exiger(jeton: unknown): Promise<void> {
    if (!this.actif) return;
    const refus = () => new ForbiddenException("L'administration s'ouvre seulement depuis son application, derrière Cloudflare.");
    const parts = typeof jeton === 'string' && jeton.length < 8192 ? jeton.split('.') : [];
    if (parts.length !== 3) throw refus();
    let tete: { alg?: string; kid?: string };
    let passe: Passe;
    try {
      tete = lire(parts[0]);
      passe = lire(parts[1]);
    } catch {
      throw refus();
    }
    if (tete?.alg !== 'RS256' || typeof tete.kid !== 'string') throw refus();
    const cle = await this.cle(tete.kid);
    if (!cle || !verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), cle, Buffer.from(parts[2], 'base64url'))) throw refus();
    const t = Date.now() / 1000;
    const auds = Array.isArray(passe.aud) ? passe.aud : [passe.aud];
    if (!auds.includes(AUD) || passe.iss !== EQUIPE || typeof passe.exp !== 'number' || passe.exp < t - MARGE || (passe.nbf ?? 0) > t + MARGE) throw refus();
  }

  /** Cloudflare change ses clés toutes les six semaines : on relit la liste chaque heure, ou dès qu'une clé est inconnue. */
  private async cle(kid: string) {
    const t = Date.now();
    if ((!this.cles.has(kid) || t - this.luesA > CLES_MS) && t - this.essaiA > RELECTURE_MS) {
      this.essaiA = t;
      this.lecture = this.relire().finally(() => (this.lecture = null));
    }
    if (!this.cles.has(kid) && this.lecture) await this.lecture;
    if (!this.cles.size) throw new ServiceUnavailableException('Cloudflare ne répond pas : réessayez dans une minute.');
    return this.cles.get(kid);
  }

  private async relire() {
    try {
      const r = await fetch(`${EQUIPE}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`réponse ${r.status}`);
      const { keys } = (await r.json()) as { keys: (webcrypto.JsonWebKey & { kid: string; kty: string })[] };
      const cles = new Map(keys.filter((k) => k.kty === 'RSA').map((k) => [k.kid, createPublicKey({ key: k, format: 'jwk' })]));
      if (!cles.size) throw new Error('aucune clé');
      this.cles = cles;
      this.luesA = Date.now();
    } catch (e) {
      // Les clés déjà connues restent valables.
      this.log.error(`Clés illisibles : ${(e as Error).message}`);
    }
  }
}
