export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  SETUP_CODE?: string;
  SIGNING_SECRET?: string;
  ENCRYPTION_SECRET?: string;
  TMDB_READ_ACCESS_TOKEN?: string;
  TMDB_API_KEY?: string;
  DEEPSEEK_API_KEY?: string;
  DEEPSEEK_MODEL?: string;
}
