import { BadRequestException, Controller, Get, HttpException, NotFoundException, Param, Post, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { mkdirSync, writeFileSync, existsSync } from 'fs';
import { join, resolve } from 'path';
import { randomUUID } from 'crypto';
import { Acteur, Moi, Public, Roles } from '../core/auth.guard';
import { PrismaService } from '../core/prisma.service';
import { abonne } from '../facturation/facturation.service';

const MAX = 5 * 1024 * 1024;
/** Place totale des photos d'une boutique : une seule ne doit pas pouvoir remplir le disque. */
const PLACE = 300e6;
const PLACE_ABONNE = 2e9;
export const DOSSIER_MEDIAS = resolve(process.env.MEDIA_DIR ?? './medias');

/** Type réel d'après les premiers octets (on ne croit pas l'extension ni l'en-tête envoyé). */
function typeReel(b: Buffer): { mime: string; ext: string } | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

@Controller('medias')
export class MediasController {
  constructor(private readonly db: PrismaService) {}

  @Roles('PROPRIETAIRE', 'GERANT')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Post()
  @UseInterceptors(FileInterceptor('fichier', { limits: { fileSize: MAX, files: 1 } }))
  async envoyer(@Moi() a: Acteur, @UploadedFile() f?: Express.Multer.File) {
    if (!f?.buffer?.length) throw new BadRequestException('Fichier manquant');
    const t = typeReel(f.buffer);
    if (!t) throw new BadRequestException('Seules les photos JPEG, PNG et WebP sont acceptées');
    const s = await this.db.shop.findUniqueOrThrow({ where: { id: a.shop }, select: { subscriptionUntil: true, marketEnabled: true } });
    if (!abonne(s) && !s.marketEnabled) throw new HttpException('Prenez un pack GalsenEAT Pro pour mettre vos photos en ligne', 402);
    const { _sum } = await this.db.media.aggregate({ where: { shopId: a.shop }, _sum: { size: true } });
    if ((_sum.size ?? 0) + f.size > (abonne(s) ? PLACE_ABONNE : PLACE)) throw new HttpException('Votre espace photos est plein. Contactez GalsenEAT.', 413);
    const id = randomUUID();
    const rel = join(a.shop, `${id}.${t.ext}`);
    mkdirSync(join(DOSSIER_MEDIAS, a.shop), { recursive: true });
    writeFileSync(join(DOSSIER_MEDIAS, rel), f.buffer);
    await this.db.media.create({ data: { id, shopId: a.shop, path: rel, mime: t.mime, size: f.size } });
    const base = (process.env.PUBLIC_URL ?? '').replace(/\/$/, '');
    return { id, url: `${base}/api/medias/${id}` };
  }

  @Public()
  @Get(':id')
  async lire(@Param('id') id: string, @Res() res: Response) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new NotFoundException();
    const m = await this.db.media.findUnique({ where: { id } });
    const chemin = m ? join(DOSSIER_MEDIAS, m.path) : '';
    if (!m || !chemin.startsWith(DOSSIER_MEDIAS) || !existsSync(chemin)) throw new NotFoundException();
    res.setHeader('Content-Type', m.mime);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.sendFile(chemin);
  }
}
