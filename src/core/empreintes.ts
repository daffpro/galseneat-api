import { HttpException, HttpStatus } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';

/**
 * Le calcul d'une empreinte occupe le processeur. Au-delà de quelques-uns à la fois, les suivants attendent leur tour ;
 * si la file est pleine, on refuse tout de suite : une rafale de robots ne fige ni la caisse ni le Market.
 */
const A_LA_FOIS = 3;
const EN_ATTENTE = 40;
let actifs = 0;
const file: (() => void)[] = [];

async function tour<T>(calcul: () => Promise<T>): Promise<T> {
  if (actifs >= A_LA_FOIS) {
    if (file.length >= EN_ATTENTE) throw new HttpException('Beaucoup de monde en ce moment. Réessayez dans un instant.', HttpStatus.SERVICE_UNAVAILABLE);
    await new Promise<void>((ok) => file.push(ok)); // la place libérée est transmise telle quelle
  } else actifs++;
  try {
    return await calcul();
  } finally {
    const suivant = file.shift();
    if (suivant) suivant();
    else actifs--;
  }
}

export const hacher = (secret: string, cout: number) => tour(() => bcrypt.hash(secret, cout));
export const comparer = (secret: string, empreinte: string) => tour(() => bcrypt.compare(secret, empreinte));
