export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  SETUP_CODE?: string;
  SIGNING_SECRET?: string;
  ENCRYPTION_SECRET?: string;
  /** MyTV 2.5：加密管理员在后台保存的 AI / TMDB 凭据；与播放 token 密钥派生域分离。 */
  CONFIG_SECRET?: string;
  TMDB_READ_ACCESS_TOKEN?: string;
  TMDB_API_KEY?: string;
  DEEPSEEK_API_KEY?: string;
  DEEPSEEK_MODEL?: string;
  /** Optional independent HGhub service endpoint and bearer token. */
  HGHUB_URL?: string;
  HGHUB_TOKEN?: string;
  /** Optional paired Cloudflare Access service token for the HGhub origin. */
  HGHUB_ACCESS_CLIENT_ID?: string;
  HGHUB_ACCESS_CLIENT_SECRET?: string;
  /** Private Worker service binding for the independent HGhub bridge. */
  HGHUB_BRIDGE?: Fetcher;
}
