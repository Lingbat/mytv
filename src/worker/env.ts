export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  SETUP_CODE?: string;
  SIGNING_SECRET?: string;
  ENCRYPTION_SECRET?: string;
}

