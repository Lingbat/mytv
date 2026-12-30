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
  /** 服务端电台目录镜像，逗号分隔的 https 基础地址；仅用于覆盖默认顺序。 */
  RADIO_BROWSER_MIRRORS?: string;
  /** Internal LX/MusicFree resolver service binding (preferred over URL mode). */
  LX_RESOLVER?: Fetcher;
  /** Optional HTTPS resolver base URL used when no service binding is configured. */
  LX_RESOLVER_URL?: string;
  /** Bearer token for the HTTPS resolver endpoint. */
  LX_RESOLVER_TOKEN?: string;
  /** 仅当值为精确的 "1" 时开启管理员直连兼容矩阵读取。 */
  MYTV_PILOT_MATRIX?: string;
  /** 单一预登记真实直播条目 ID；必须命中固定五条摘要白名单之一。 */
  MYTV_PILOT_LIVE?: string;
  /** 仅当值为精确的 "1" 时紧急停止签发与续租，仍允许安全停止既有租约。 */
  MYTV_PILOT_KILL?: string;
}
