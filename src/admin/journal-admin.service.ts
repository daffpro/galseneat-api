import { Injectable } from '@nestjs/common';
import { Administrateur } from '../core/auth.guard';
import { PrismaService } from '../core/prisma.service';

/** Trace de chaque décision de l'administration (relue dans l'onglet Journal). */
@Injectable()
export class JournalAdminService {
  constructor(private readonly db: PrismaService) {}

  async ecrire(m: Administrateur, action: string, summary: string) {
    const a = await this.db.admin.findUnique({ where: { id: m.sub }, select: { name: true } });
    await this.db.adminLog.create({ data: { adminId: m.sub, adminName: a?.name ?? 'Administration', action, summary: summary.slice(0, 300) } });
  }
}
