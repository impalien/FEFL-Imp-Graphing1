import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is not set. See docs/SETUP.md step 2.');
export const pool = new pg.Pool({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(url) ? undefined : { rejectUnauthorized: false }, max: 4, application_name: `fefl-collector ${process.env.GITHUB_RUN_ID ?? 'local'}` });
pool.on('error', (e) => console.warn('[db] idle connection dropped: ' + e.message));
export const close = () => pool.end();
