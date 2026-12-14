import { Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from './prisma.service';

const VALIDITE_MIN = 10;
const empreinte = (code: string) => createHash('sha256').update(code).digest('hex');

/**
 * Passer d'un site GalsenEAT à un autre sans retaper son mot de passe : un code à usage unique, valable quelques minutes.
 * La base n'en garde que l'empreinte, et le jeton de session ne circule jamais dans une adresse.
 */
@Injectable()
export class PassageService {
  constructor(private readonly db: PrismaService) {}

  async creer(kind: 'staff' | 'client', accountId: string) {
    const code = randomBytes(24).toString('base64url');
    const maintenant = new Date();
    // Un seul passage ouvert par compte ; les périmés partent en même temps.
    await this.db.passage.deleteMany({ where: { OR: [{ expiresAt: { lt: maintenant } }, { kind, accountId }] } });
    await this.db.passage.create({ data: { id: empreinte(code), kind, accountId, expiresAt: new Date(maintenant.getTime() + VALIDITE_MIN * 60_000) } });
    return { code, minutes: VALIDITE_MIN };
  }

  async ouvrir(kind: 'staff' | 'client', code: string): Promise<string> {
    // La suppression décide : deux ouvertures au même instant, une seule réussit.
    const p = await this.db.passage.delete({ where: { id: empreinte(code), kind } }).catch(() => null);
    if (!p || p.expiresAt.getTime() < Date.now()) throw new UnauthorizedException('Ce lien a expiré : connectez-vous avec votre numéro et votre mot de passe.');
    return p.accountId;
  }
}
