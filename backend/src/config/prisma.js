const { PrismaClient } = require('@prisma/client');

function getPrismaInstance() {
  const dbUrl = (process.env.DATABASE_URL || '').trim();
  const options = {};

  if (dbUrl) {
    let connectionUrl = dbUrl;
    // If using the Supabase pooled connection on port 6543, ensure pgbouncer=true is appended
    if (dbUrl.includes(':6543') && !connectionUrl.includes('pgbouncer=true')) {
      connectionUrl = connectionUrl + (connectionUrl.includes('?') ? '&' : '?') + 'pgbouncer=true';
    }
    options.datasources = {
      db: { url: connectionUrl }
    };
  }

  return new PrismaClient(options);
}

if (!global.prisma) {
  global.prisma = getPrismaInstance();
}
const prisma = global.prisma;

module.exports = prisma;
