// Génère prisma/postgres/schema.prisma (production, PostgreSQL) à partir de prisma/schema.prisma (développement, SQLite).
// Prisma ne permet pas de choisir le moteur par variable : on dérive le schéma (les String sont des TEXT en PostgreSQL).
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
const s = readFileSync('prisma/schema.prisma', 'utf8').replace('provider = "sqlite"', 'provider = "postgresql"');
mkdirSync('prisma/postgres', { recursive: true });
writeFileSync('prisma/postgres/schema.prisma', '// FICHIER GÉNÉRÉ par scripts/schema-postgres.mjs — ne pas modifier.\n' + s);
console.log('prisma/postgres/schema.prisma écrit');
