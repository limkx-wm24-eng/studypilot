// Preloaded before every test module so no database can use inherited production settings.
process.env.DATABASE_URL = '';
process.env.DB_PATH = ':memory:';
process.env.STUDYPILOT_TEST_POSTGRES = '';
process.env.COURSE_CREDIT_LEGACY_OBSERVATION_FILE = '';
process.env.INGRESS_MODE = 'direct';
process.env.TRUSTED_PROXY_CIDRS = '';
process.env.AUTH_RATE_LIMIT_KEY = '17'.repeat(32); // Public synthetic fixture, never production configuration.
process.env.MAIL_API_KEY = '';
process.env.MAIL_PROVIDER = '';
for (const name of ['AUTH_WORK_PER_MINUTE', 'AUTH_WORK_PER_CLIENT_MINUTE', 'AUTH_REGISTER_PER_IP_HOUR', 'AUTH_REGISTER_PER_HOUR']) process.env[name] = '512';
process.env.AUTH_WORK_PENDING = '64';
