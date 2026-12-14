import 'dotenv/config';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { json, urlencoded } from 'express';
import { AppModule } from './app.module';

async function bootstrap() {
  const secret = process.env.JWT_SECRET ?? '';
  if (secret.length < 32 || secret === 'a-remplacer') throw new Error('JWT_SECRET manquant ou trop court : voir api/.env.example');
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  // Derrière Caddy : l'adresse réelle vient de X-Forwarded-For (sinon tout le monde partage la limite de tentatives).
  if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
  app.disable('x-powered-by');
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  // Seule la synchronisation envoie de gros volumes ; partout ailleurs, un envoi énorme est refusé avant d'être lu.
  app.use('/api/sync/push', json({ limit: '8mb' }));
  app.use(json({ limit: '300kb' }));
  app.use(urlencoded({ extended: false, limit: '100kb' }));
  app.setGlobalPrefix('api');
  const origines = (process.env.CORS_ORIGIN ?? '').split(',').map((o) => o.trim()).filter(Boolean);
  app.enableCors({
    // Les applis Flutter natives n'envoient pas d'Origin ; les navigateurs doivent être sur la liste.
    origin: (origin, cb) => cb(null, !origin || origines.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)),
    allowedHeaders: ['Authorization', 'Content-Type', 'X-Appareil', 'X-Appli'],
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
  });
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidUnknownValues: false }));
  app.enableShutdownHooks();
  const port = Number(process.env.PORT ?? 3270);
  await app.listen(port, '0.0.0.0');
  console.log(`API GalsenEAT prête sur http://localhost:${port}/api`);
}
void bootstrap();
