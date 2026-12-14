// Point d'entrée en production (Passenger / LiteSpeed chez PlanetHoster N0C).
// process.cwd() doit être le dossier de l'application : .env y est lu.
process.chdir(__dirname);
require('./dist/main');
