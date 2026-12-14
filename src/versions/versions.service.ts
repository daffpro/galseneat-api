import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../core/prisma.service';

export const APPLIS = ['pro', 'market', 'livreur'] as const;
export type Appli = (typeof APPLIS)[number];
export const NOMS: Record<Appli, string> = { pro: 'GalsenEAT Pro', market: 'GalsenEAT Market', livreur: 'GalsenEAT Livreur' };
const LIENS: Record<Appli, string> = { pro: 'appPro', market: 'appMarket', livreur: 'appLivreur' };
export const VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
/** Un téléphone compte dans la liste s'il a ouvert l'appli ces 30 derniers jours. */
const ACTIF = 30 * 864e5;
const CACHE = 30_000;

export interface Regle { mini: string; derniere: string; lien: string }
export type Etat = 'a_jour' | 'conseillee' | 'obligatoire';

/** Vrai si la version `a` vient avant `b` (1.9.0 < 1.10.0). */
export function avant(a: string, b: string) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}

@Injectable()
export class VersionsService {
  private readonly log = new Logger('Versions');
  private lu = 0;
  private regles_: Record<Appli, Regle> | null = null;
  /** Ce qui est déjà noté aujourd'hui, pour ne pas écrire en base à chaque requête. */
  private readonly notes = new Map<string, string>();

  constructor(private readonly db: PrismaService) {}

  async regles(): Promise<Record<Appli, Regle>> {
    if (this.regles_ && Date.now() - this.lu < CACHE) return this.regles_;
    const cles = APPLIS.flatMap((a) => [`mini.${a}`, `derniere.${a}`, LIENS[a]]);
    const l = new Map((await this.db.setting.findMany({ where: { key: { in: cles } } })).map((x) => [x.key, x.value]));
    this.lu = Date.now();
    return (this.regles_ = Object.fromEntries(
      APPLIS.map((a) => [a, { mini: l.get(`mini.${a}`) ?? '', derniere: l.get(`derniere.${a}`) ?? '', lien: l.get(LIENS[a]) ?? '' }]),
    ) as Record<Appli, Regle>);
  }

  async etat(appli: Appli, version: string): Promise<{ etat: Etat; derniere: string; lien: string }> {
    const r = (await this.regles())[appli];
    // Sans lien de téléchargement, on ne demande rien : la personne resterait bloquée sans solution.
    const etat: Etat = !r.lien ? 'a_jour' : r.mini && avant(version, r.mini) ? 'obligatoire' : r.derniere && avant(version, r.derniere) ? 'conseillee' : 'a_jour';
    return { etat, derniere: r.derniere, lien: r.lien };
  }

  async regler(appli: Appli, mini: string, derniere: string) {
    if (mini && !derniere) throw new BadRequestException('Indiquez d’abord la dernière version publiée');
    if (mini && avant(derniere, mini)) throw new BadRequestException('La version obligatoire ne peut pas dépasser la dernière version publiée');
    this.regles_ = null;
    if (mini && !(await this.regles())[appli].lien) throw new BadRequestException(`Ajoutez d’abord le lien de téléchargement de ${NOMS[appli]} dans les réglages`);
    for (const [key, value] of [[`mini.${appli}`, mini], [`derniere.${appli}`, derniere]]) {
      await this.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
    }
    this.regles_ = null;
  }

  /** Versions installées, les plus récentes d'abord. */
  async tableau() {
    this.regles_ = null;
    const regles = await this.regles();
    const where = { appVersion: { not: null }, appSeenAt: { gte: new Date(Date.now() - ACTIF) } };
    const [pro, market, livreur] = await Promise.all([
      this.db.device.groupBy({ by: ['appVersion'], where: { ...where, revoked: false }, _count: true }),
      this.db.customer.groupBy({ by: ['appVersion'], where: { ...where, deletedAt: null }, _count: true }),
      this.db.courier.groupBy({ by: ['appVersion'], where, _count: true }),
    ]);
    const lignes: Record<Appli, { version: string; nombre: number }[]> = { pro: ranger(pro), market: ranger(market), livreur: ranger(livreur) };
    return APPLIS.map((id) => ({ id, nom: NOMS[id], ...regles[id], telephones: lignes[id] }));
  }

  /** Note la version ouverte par ce compte, une fois par jour. */
  noter(appli: Appli, version: string, req: { headers: Record<string, unknown>; acteur?: { shop: string }; client?: { sub: string }; livreur?: { sub: string } }) {
    const id = appli === 'pro' ? req.acteur && (req.headers['x-appareil'] as string | undefined) : appli === 'market' ? req.client?.sub : req.livreur?.sub;
    if (!id) return;
    const cle = `${appli}:${id}`;
    const note = `${version}:${new Date().toISOString().slice(0, 10)}`;
    if (this.notes.get(cle) === note) return;
    if (this.notes.size > 20_000) this.notes.clear();
    this.notes.set(cle, note);
    const q = { where: { id }, data: { appVersion: version, appSeenAt: new Date() } };
    const ecrire: Promise<{ count: number }> = appli === 'pro' ? this.db.device.updateMany({ ...q, where: { id, shopId: req.acteur!.shop } }) : appli === 'market' ? this.db.customer.updateMany(q) : this.db.courier.updateMany(q);
    // Appareil pas encore enregistré : il sera noté à la requête suivante.
    ecrire.then((r) => r.count || this.notes.delete(cle)).catch((e) => {
      this.notes.delete(cle);
      this.log.warn(`Version non notée : ${(e as Error).message}`);
    });
  }
}

function ranger(l: { appVersion: string | null; _count: number }[]) {
  return l.map((x) => ({ version: x.appVersion!, nombre: x._count })).sort((a, b) => (avant(a.version, b.version) ? 1 : -1));
}
