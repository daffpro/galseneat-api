import { HttpException, HttpStatus } from '@nestjs/common';
import { comparer } from './empreintes';
import { BLOCAGE_MS, ESSAIS_MAX, verifierBlocage } from './outils';

type Compteur = { failedLogins: number; lockedUntil: Date | null };
/** Table Prisma d'un compte qui se connecte (membre, client, livreur, administrateur). */
interface Comptes {
  update(a: { where: { id: string }; data: { failedLogins: { increment: number } }; select: { failedLogins: true } }): PromiseLike<{ failedLogins: number }>;
  updateMany(a: { where: { id: string; lockedUntil?: null | { lte: Date } }; data: Partial<Compteur> }): PromiseLike<{ count: number }>;
}

/** Empreinte sans mot de passe : même durée de réponse quand le compte n'existe pas. */
const LEURRE = '$2b$12$Kub.OrBSyrFrYmvzwNFjWOIOcWQq3zHoFRuBsRKhaofe5C4eu/NAO';
export const leurrer = (secret: string) => comparer(secret, LEURRE);

/**
 * Compare un mot de passe ou un PIN. L'essai est compté dans la base AVANT la comparaison :
 * des dizaines d'essais envoyés au même instant ne comptent pas pour un seul.
 */
export async function essayer(comptes: Comptes, e: { id: string } & Compteur, secret: string, empreinte: string): Promise<{ bon: boolean; essais: number }> {
  verifierBlocage(e.lockedUntil);
  const { id } = e;
  // Blocage terminé : le compteur repart de zéro.
  if (e.lockedUntil) await comptes.updateMany({ where: { id, lockedUntil: { lte: new Date() } }, data: { failedLogins: 0, lockedUntil: null } });
  const { failedLogins: essais } = await comptes.update({ where: { id }, data: { failedLogins: { increment: 1 } }, select: { failedLogins: true } });
  if (essais >= ESSAIS_MAX) await comptes.updateMany({ where: { id, lockedUntil: null }, data: { lockedUntil: new Date(Date.now() + BLOCAGE_MS) } });
  if (essais > ESSAIS_MAX) throw new HttpException('Trop d’essais. Réessayez dans 15 min.', HttpStatus.TOO_MANY_REQUESTS);
  const bon = await comparer(secret, empreinte);
  if (bon) await comptes.updateMany({ where: { id }, data: { failedLogins: 0, lockedUntil: null } });
  return { bon, essais };
}
