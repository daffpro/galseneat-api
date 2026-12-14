import { vitrinesSelonPack } from '../facturation/facturation.service';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../core/prisma.service';
import { EN_COURS } from '../livraison/livraison.service';
import { CommandesService } from '../market/commandes.service';

/** La boutique est relancée après 2 h ; sans réponse après 48 h, la commande est annulée. */
export const RELANCE_H = 2;
export const ANNULATION_H = 48;

export const sansReponseDepuis = (heures: number): Prisma.MarketOrderWhereInput => ({ status: 'recue', receivedAt: null, createdAt: { lt: new Date(Date.now() - heures * 3600e3) } });

/** Commandes Market restées sans réponse. */
@Injectable()
export class VeilleService {
  private readonly log = new Logger('Veille');
  private dernier = 0;
  private enCours = false;

  constructor(private readonly db: PrismaService, private readonly commandes: CommandesService) {}

  async passer() {
    if (this.enCours || Date.now() - this.dernier < Number(process.env.VEILLE_MS ?? 4 * 60_000)) return;
    this.enCours = true;
    this.dernier = Date.now();
    try {
      // Vitrines sans pack mises en pause, et rouvertes dès qu'un pack est payé.
      await vitrinesSelonPack(this.db);
      await this.db.marketOrder.updateMany({ where: { ...sansReponseDepuis(RELANCE_H), remindedAt: null }, data: { remindedAt: new Date() } });
      const l = await this.db.marketOrder.findMany({
        // Un rendez-vous ou une location jamais confirmés tombent aussi quand leur heure est passée.
        where: { OR: [sansReponseDepuis(ANNULATION_H), { status: 'recue', receivedAt: null, startAt: { lt: new Date() } }] },
        select: { id: true }, orderBy: { createdAt: 'asc' }, take: 100,
      });
      for (const { id } of l) {
        // Un livreur est déjà dessus : la boutique a bien répondu, même si elle n'a pas changé l'état.
        if (await this.db.delivery.count({ where: { marketOrderId: id, status: { in: [...EN_COURS, 'livree'] } } })) continue;
        await this.commandes.annuler(id, 'Annulée automatiquement : la boutique n’a pas répondu à temps', 'delai').catch((e: Error) => this.log.warn(`${id} : ${e.message}`));
      }
    } catch (e) {
      this.log.warn((e as Error).message);
    } finally {
      this.enCours = false;
    }
  }
}
