import { Injectable } from '@nestjs/common';
import { PrismaService } from './prisma.service';

export interface EntreeJournal {
  shopId: string;
  employeeId?: string | null;
  deviceId?: string | null;
  action: string;
  entity?: string;
  entityId?: string;
  summary?: string;
  details?: unknown;
  ip?: string;
}

/** Journal d'activité. N'échoue jamais : un journal en panne ne doit pas bloquer une vente. */
@Injectable()
export class JournalService {
  constructor(private readonly db: PrismaService) {}

  async ecrire(e: EntreeJournal | EntreeJournal[]): Promise<void> {
    const lignes = (Array.isArray(e) ? e : [e]).map((x) => ({
      shopId: x.shopId,
      employeeId: x.employeeId ?? null,
      deviceId: x.deviceId ?? null,
      action: x.action,
      entity: x.entity ?? null,
      entityId: x.entityId ?? null,
      summary: x.summary?.slice(0, 300) ?? null,
      details: x.details === undefined ? null : JSON.stringify(x.details).slice(0, 4000),
      ip: x.ip ?? null,
    }));
    if (!lignes.length) return;
    try {
      await this.db.activityLog.createMany({ data: lignes });
    } catch (err) {
      console.error('Journal indisponible', err);
    }
  }
}
