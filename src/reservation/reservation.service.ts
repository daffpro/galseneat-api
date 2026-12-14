import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { MarketProduct, Prisma, Shop } from '@prisma/client';
import { json } from '../core/outils';
import { PrismaService } from '../core/prisma.service';
import { Declinaison } from '../prix/prix.service';

type Tx = Prisma.TransactionClient;
const MIN = 60_000;
const JOUR = 864e5;
/** Un créneau commence toutes les 30 minutes, au plus tôt deux heures après la demande. */
const PAS = 30;
const DELAI = 2 * 60 * MIN;
/** Trajet compté après un rendez-vous chez le client. */
const TRAJET = 30;
export const HORIZON_JOURS = 60;
export const LOCATION_MAX_JOURS = 30;

/** Horaires par jour de la semaine (0 = dimanche) ; null = fermé. */
export type Horaires = Record<string, [string, string] | null>;
export const HORAIRES_DEFAUT: Horaires = { 0: ['11:00', '22:00'], 1: ['11:00', '22:00'], 2: ['11:00', '22:00'], 3: ['11:00', '22:00'], 4: ['11:00', '22:00'], 5: ['11:00', '22:00'], 6: ['11:00', '22:00'] };
export const horaires = (s: { hours: string | null }) => json<Horaires>(s.hours, HORAIRES_DEFAUT);

// Dakar vit à l'heure universelle toute l'année : une date locale se lit telle quelle.
export const lireDate = (t: unknown): Date | null => {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/.exec(String(t ?? ''));
  const d = m ? new Date(`${m[1]}T${m[2] ?? '00:00'}:00Z`) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};
export const jourDe = (d: Date) => d.toISOString().slice(0, 10);
export const heureDe = (d: Date) => d.toISOString().slice(11, 16);
const minutes = (h: string) => Number(h.slice(0, 2)) * 60 + Number(h.slice(3, 5));

type Agenda = { startsAt: Date; endsAt: Date };
type BoutiqueAgenda = Pick<Shop, 'id' | 'hours' | 'capacity' | 'closedDays'>;
type Prestation = Pick<MarketProduct, 'kind' | 'duration'>;

/** Rendez-vous et locations : ce qui est pris, ce qui est libre. */
@Injectable()
export class ReservationService {
  constructor(private readonly db: PrismaService) {}

  duree(p: Prestation, v: Declinaison | undefined, personnes: number, domicile: boolean) {
    return (v?.duree ?? p.duration ?? 60) * Math.max(1, personnes) + (domicile ? TRAJET : 0);
  }

  /** Créneaux libres d'un jour. `pris` : les rendez-vous de la boutique autour de ce jour. */
  private creneaux(s: BoutiqueAgenda, jour: Date, duree: number, pris: Agenda[]) {
    const h = horaires(s)[jour.getUTCDay()];
    if (!h || json<string[]>(s.closedDays, []).includes(jourDe(jour))) return [];
    const [ouvre, ferme] = h.map(minutes);
    const r: string[] = [];
    for (let m = ouvre; m < ferme; m += PAS) {
      // Une prestation plus longue que la journée (mariage, reportage) se prend à l'ouverture.
      if (m + duree > ferme && !(m === ouvre && duree >= ferme - ouvre)) break;
      const debut = new Date(jour.getTime() + m * MIN);
      if (debut.getTime() < Date.now() + DELAI) continue;
      if (this.placeLibre(s.capacity, debut, new Date(debut.getTime() + duree * MIN), pris)) r.push(heureDe(debut));
    }
    return r;
  }

  /** Jamais plus de `capacite` rendez-vous en même temps, à aucun moment du créneau. */
  private placeLibre(capacite: number, debut: Date, fin: Date, pris: Agenda[]) {
    const genants = pris.filter((b) => b.startsAt < fin && b.endsAt > debut);
    const moments = [debut, ...genants.map((b) => b.startsAt).filter((d) => d > debut)];
    return moments.every((t) => genants.filter((b) => b.startsAt <= t && b.endsAt > t).length < capacite);
  }

  /** Pièces louées un jour donné. Une pièce remise et pas encore rendue reste prise, même en retard. */
  private louees(jour: Date, pris: (Agenda & { qty: number; out: boolean })[]) {
    const fin = new Date(jour.getTime() + JOUR);
    const auj = new Date(jourDe(new Date()) + 'T00:00:00Z');
    return pris.filter((b) => b.startsAt < fin && (b.endsAt > jour || (b.out && jour <= auj))).reduce((n, b) => n + b.qty, 0);
  }

  private prisLocation(db: Tx | PrismaService, shopId: string, variantId: string, de: Date, sauf?: string) {
    return db.booking.findMany({ where: { shopId, kind: 'location', variantId, orderId: sauf ? { not: sauf } : undefined, OR: [{ endsAt: { gt: de } }, { out: true }] } });
  }
  private prisRdv(db: Tx | PrismaService, shopId: string, de: Date, a: Date, sauf?: string) {
    return db.booking.findMany({ where: { shopId, kind: 'rdv', orderId: sauf ? { not: sauf } : undefined, startsAt: { lt: a }, endsAt: { gt: de } } });
  }

  /** Calendrier montré au client, à partir d'aujourd'hui. */
  async disponibilites(p: MarketProduct & { shop: Shop }, v: Declinaison, o: { personnes: number; domicile: boolean }) {
    const auj = new Date(jourDe(new Date()) + 'T00:00:00Z');
    const jours = Array.from({ length: HORIZON_JOURS }, (_, i) => new Date(auj.getTime() + i * JOUR));
    const fin = new Date(auj.getTime() + (HORIZON_JOURS + 2) * JOUR);
    if (p.kind === 'location') {
      const pris = await this.prisLocation(this.db, p.shopId, v.id, auj);
      return { genre: 'location', jours: jours.map((d) => ({ date: jourDe(d), libres: Math.max(0, v.stock - this.louees(d, pris)) })) };
    }
    const duree = this.duree(p, v, o.personnes, o.domicile);
    const pris = await this.prisRdv(this.db, p.shopId, auj, fin);
    return { genre: 'service', duree, jours: jours.map((d) => ({ date: jourDe(d), creneaux: this.creneaux(p.shop, d, duree, pris) })) };
  }

  /** Dernier contrôle, dans la transaction qui crée la commande : deux clients ne prennent pas la même place. */
  async verifier(tx: Tx, p: MarketProduct & { shop: Shop }, v: Declinaison, debut: Date, fin: Date, qte: number, orderId?: string) {
    if (p.kind === 'location') {
      const pris = await this.prisLocation(tx, p.shopId, v.id, debut, orderId);
      for (let d = debut.getTime(); d < fin.getTime(); d += JOUR) {
        const libres = v.stock - this.louees(new Date(d), pris);
        if (libres < qte) throw new ConflictException(libres > 0 ? `Plus que ${libres} disponible${libres > 1 ? 's' : ''} à ces dates` : 'Déjà loué à ces dates : choisissez d’autres jours');
      }
      return;
    }
    const jour = new Date(jourDe(debut) + 'T00:00:00Z');
    const pris = await this.prisRdv(tx, p.shopId, jour, new Date(Math.max(fin.getTime(), jour.getTime() + JOUR)), orderId);
    if (!this.creneaux(p.shop, jour, (fin.getTime() - debut.getTime()) / MIN, pris).includes(heureDe(debut))) throw new ConflictException('Ce créneau vient d’être pris : choisissez une autre heure');
  }

  /** Dates demandées par le client, contrôlées avant de chiffrer. */
  periode(p: Prestation, v: Declinaison, b: { debut: string; fin?: string; personnes: number; domicile: boolean }) {
    const debut = lireDate(b.debut);
    if (!debut) throw new BadRequestException('Date invalide');
    const limite = Date.now() + HORIZON_JOURS * JOUR;
    if (debut.getTime() > limite) throw new BadRequestException(`Réservation possible jusqu’à ${HORIZON_JOURS} jours à l’avance`);
    if (p.kind !== 'location') return { debut, fin: new Date(debut.getTime() + this.duree(p, v, b.personnes, b.domicile) * MIN), jours: 1 };
    const d = new Date(jourDe(debut) + 'T00:00:00Z');
    const dernier = lireDate(b.fin) ?? d;
    const jours = Math.round((new Date(jourDe(dernier) + 'T00:00:00Z').getTime() - d.getTime()) / JOUR) + 1;
    if (jours < 1) throw new BadRequestException('La date de retour doit suivre la date de départ');
    if (jours > LOCATION_MAX_JOURS) throw new BadRequestException(`Location de ${LOCATION_MAX_JOURS} jours au plus : contactez la boutique pour plus long`);
    if (jourDe(d) < jourDe(new Date())) throw new BadRequestException('Cette date est passée');
    return { debut: d, fin: new Date(d.getTime() + jours * JOUR), jours };
  }

  /** Reporte dans l'agenda une commande de la boutique, prise sur Market ou au comptoir. */
  async projeter(tx: Tx, shopId: string, id: string, o: Record<string, unknown>, supprimee = false) {
    await tx.booking.deleteMany({ where: { orderId: id, shopId } });
    const debut = lireDate(o.start_at);
    const rendu = lireDate(o.returned_at);
    if (supprimee || !debut || o.status === 'annulee' || (o.kind === 'location' && rendu)) return;
    const fin = lireDate(o.end_at) ?? new Date(debut.getTime() + 60 * MIN);
    if (fin <= debut) return;
    const base = { shopId, orderId: id, startsAt: debut, endsAt: fin };
    if (o.kind !== 'location') {
      await tx.booking.create({ data: { ...base, kind: 'rdv' } });
      return;
    }
    const items = await tx.syncRecord.findMany({ where: { shopId, table: 'order_items', deleted: false, data: { contains: id } } });
    for (const i of items.map((x) => json<Record<string, unknown>>(x.data, {})).filter((x) => x.order_id === id && x.variant_id)) {
      await tx.booking.create({ data: { ...base, kind: 'location', variantId: String(i.variant_id), qty: Math.max(1, Number(i.qty) || 1), out: o.status === 'livree' } });
    }
  }
}
