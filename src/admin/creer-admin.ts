/**
 * Crée un administrateur de la plateforme, ou change son mot de passe (ses sessions sont alors coupées).
 * À lancer sur le serveur : node dist/admin/creer-admin
 * Le mot de passe se tape au clavier sans s'afficher ; pour les tests locaux, il vient de ADMIN_TELEPHONE / ADMIN_MOT_DE_PASSE.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { createInterface } from 'readline';
import { telephone, verifierMotDePasse } from '../core/outils';

function demander(question: string, cache = false): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise((ok) => {
    rl.question(question, (r) => {
      rl.close();
      if (cache) process.stdout.write('\n');
      ok(r.trim());
    });
    // Rien ne s'affiche pendant la saisie du mot de passe.
    if (cache) (rl as unknown as { _writeToOutput: () => void })._writeToOutput = () => undefined;
  });
}

async function principal() {
  const db = new PrismaClient();
  try {
    const { ADMIN_TELEPHONE, ADMIN_MOT_DE_PASSE } = process.env;
    const phone = telephone(ADMIN_TELEPHONE ?? (await demander('Téléphone (votre identifiant) : ')));
    const name = (ADMIN_TELEPHONE ? '' : await demander('Votre nom : ')) || 'Administrateur';
    const mdp = ADMIN_MOT_DE_PASSE ?? (await demander('Mot de passe (12 caractères minimum, lettres et chiffres) : ', true));
    verifierMotDePasse(mdp);
    if (mdp.length < 12) throw new Error('Mot de passe administrateur : 12 caractères minimum');
    if (!ADMIN_MOT_DE_PASSE && mdp !== (await demander('Encore une fois : ', true))) throw new Error('Les deux mots de passe sont différents');
    const passwordHash = await bcrypt.hash(mdp, 12);
    await db.admin.upsert({
      where: { phone },
      create: { phone, name, passwordHash },
      update: { name, passwordHash, tokenVersion: { increment: 1 }, failedLogins: 0, lockedUntil: null },
    });
    console.log(`Administrateur ${phone} prêt.`);
  } finally {
    await db.$disconnect();
  }
}
principal().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
