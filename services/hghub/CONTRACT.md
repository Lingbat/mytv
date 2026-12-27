# HGhub Service / MyTV 0.11.0

Browser POST /api/hghub/<op> via existing apiRequest with JSON, auth + CSRF. Worker -> configured HTTPS base + /v1/<op>, same JSON body, Authorization: Bearer <HGHUB_TOKEN>, X-MyTV-User: <authenticated user id>, no other credentials, no redirects. Env HGHUB_URL and HGHUB_TOKEN. No configuration means hidden. Default requests cover ordinary sources only. Private requests require the binding transport below. No arbitrary commands or browser-provided upstream URLs. All responses JSON no-store. Success is a direct JSON object (no data wrapper). Failures {error:{code,message}} (adapt browser-facing errors to MyTV conventions).

- providers {} -> {providers:[{id,name,version}]}.
- home {provider} -> {items:[{id,title,subtitle?}]} flattened HPP home.getSections.
- search {provider,query} -> same, search.search query 1..80 characters.
- categories {provider} -> {items:[{id,title}]} from catalog.getCategories.
- list {provider,categoryId} -> same as home, catalog.list.
- detail {provider,id} -> {id,title,description?,playlists:[{id,label,capability?,episodes:[{id,label}]}]} media.getDetail.
- resolve {provider,mediaId,playlistId,episodeId,reason?} -> {mode:"direct",url,format:"hls"|"progressive"} via media.resolvePlayback. reason play (default) or refresh.
- health {} -> {ok:true,version:"0.11.0"}.

IDs other than provider are opaque service handles [a-zA-Z0-9_-]{16,96}, bound to user and provider. Provider IDs [A-Za-z0-9._-]{1,64}. Max 40 items, 20 playlists, 300 episodes each, 256 KiB response. Display text only, no images/HTML, no header, cookie, url fields except HTTPS resolve. Short token lifetime; don't persist handles or URLs. No full video proxy or fallback to legacy proxy.

## Private transport

Pages supplies HGHUB_BRIDGE (Service Binding), calls https://hghub.internal/v1/<op> with the authenticated user and JSON only, and never falls back to public HTTPS when a binding call fails. The bridge holds the service bearer secret and calls HGHUB_VPC, configured for HTTP on 127.0.0.1:17896 through a private tunnel. The host label in the binding request is internal. No public routes or previews are needed. Bind only the intended Pages project. Do not share one service instance across tenants or environments unless user identifiers are independently scoped.

Resolve 422 returns a fixed code in error.code: host_not_allowed, dns_failed, unsafe_address or unsupported. Diagnostic messages do not include the upstream URL or hostname. Unregistered candidate hosts are reviewed by an operator and are never approved by an ordinary client. The existing service token and private transport remain unchanged.

For an active source in the service catalog, a host_not_allowed resolve may also return an opaque candidateTicket and kind: "entry". An admin-authorized segment observation may return a candidateTicket and kind: "segment". Tickets expire after two minutes and are bound to the authenticated user, current public/private scope, private grant binding when present, provider version and active revision. They contain no browser-supplied host authority.

An administrator may POST /v1/manage with X-MyTV-Admin: 1 and {"action":"approveCandidate","candidateTicket":"...","kind":"entry"|"segment"}. Private approvals also include space: "private" and require the same live private binding. The service resolves the recorded hostname, rejects any non-public DNS answer, and requires a verified TLS connection to that hostname on port 443. The request cannot provide a hostname. Approval persists one exact host for the authenticated user, matching public/private scope and active provider revision. Entry hosts are used for media URL validation. Segment hosts are returned only in that user's playback document policy. The revision stays unchanged so handles from the failed playback can be used for resolve again. Existing permissions actions retain their plugin-wide replacement behavior.

The service API supports this approval and retry sequence. A playback UI must surface the ticket to an authenticated administrator, call approveCandidate, then repeat resolve with the existing handles to provide a single-click flow.

## Optional private catalog and playlist hints

Except for health, a browser can request the private catalog with JSON `space: "private"`. The Pages Worker checks login, CSRF and the current PIN grant before forwarding and checks the same grant again before returning results. It derives X-MyTV-Private-Binding from the grant and signing secret. No raw grant or client-supplied scope headers are forwarded. Only a trusted Pages service binding may call the bridge. The bridge and ECS require the private marker and binding together. The binding scopes handles and is not an independently verifiable PIN credential. Never expose the bridge publicly.

ECS filters catalog entries and individual operations by scope. A new grant changes the handle namespace. Already delivered third-party media URLs remain governed by their issuer. Locking tears down the client and blocks new resolutions, but cannot revoke a URL at a third party.

Playlist capability is optional. `external` suppresses in-app playback controls. `direct` means a candidate for direct playback, subject to resolution and media checks. Missing or `unknown` keeps the old behavior. Upgrade the Pages decoder before enabling ECS capability output. Roll back ECS before reverting Pages.

## Managed catalog protocol (0.11)

- Pages sends X-MyTV-Catalog 2 only through its private service binding. Without it legacy display shapes remain available. A managed provider can declare methods using native names. Missing methods retains the legacy UI. Older clients need an application refresh to consume new media origins.
- home returns items, optional sections (id, title, more, items) and optional next. categories can include children. The new section operation requires provider and sectionId. home, section, list and search accept cursor. The client passes next unchanged. Handles are scoped to caller, grant, plugin revision and operation. A stale revision requires refreshing the list.
- POST /api/admin/hghub goes through role and CSRF checks, then /v1/manage over the binding with X-MyTV-Admin 1. Only the trusted Worker may assert this header. No generic IPC. Actions are list, preview, install, enable, disable, rollback, remove. Use the current revision for writes and the empty string for a new ID. Preview returns a digest. Installation rechecks the exact bytes and ID. An optional public HTTPS origin records the subscription, mediaHosts authorizes roots, and segmentHosts is restricted to the playback document. The private scope needs the live PIN grant in addition to the admin role.
- POST /api/admin/hghub/distribution reads a public HTTPS UTF-8 JS file or one manifest level. Remote source is data for explicit administrator review. Neither the Worker nor the UI evaluates it.
- A v2 managed resolve may include frameTicket. GET /api/hghub/frame consumes an authenticated lookup via POST /v1/frame. The policy is returned only for the same user, grant and active provider revision. The iframe receives no signed URL via query string. Only the direct player receives the media URL. A frame ticket expires in 60 seconds. This is a policy lookup, not a media proxy.
- POST /v1/revoke is an internal notification after grant deletion. The Worker denies revoked access even if the notification fails. The pool also evicts idle workers. URLs already issued to third parties retain the issuer's own expiration.

## 批量目录与授权增量

使用 `hghub --stage-library HOST STATE_COPY BUNDLE` 在隔离的非 root 副本中合并，生产目录运行时不直接调用。STATE_COPY 是现有 plugins.json 的独立复制目录。BUNDLE 为 entries 数组和按 SHA-256 索引的 approved 对象。每项记录 code、sha256、id、version、grade、repositories 和 capabilities，按 UTF-8 去 BOM 源码摘要去重。approved 的每个值分别包含 roots 与 segments，仅允许本次确认过的普通样本。保留已安装项的启停、权限、版本和运行代次。重复 ID 的其他源码使用独立实例 ID，调用原宿主时还原 sourceId。不可只按版本号覆盖。

最多 256 个实例，每实例最多两代，总源码 32 MiB。未验证项只在隔离宿主执行 installOnly 并停用；仅在管理员显式启用时初始化。missing 与 adult 都只在 PIN 空间可见，missing 不等于成人分类。能力元数据是静态线索。仍需具备可用的原版宿主能力。

入口域名为空时可以浏览，不允许播放。运行时遇到未获准的入口，仅保留当前代次最多 12 个候选主机名，进程重启后丢弃。管理员核对后以 permissions 动作确认新的 mediaHosts 与 segmentHosts；变更替换代次并释放旧实例。子清单、分片、跳转仍需真实媒体验证。禁止自动扩大授权或写入通配符。

### 同一来源轮换一级子域

默认只允许精确主机。操作员对指定 ID、源码摘要和父域单独确认后，在状态副本执行 `hghub --stage-rotation STATE_COPY ID SHA256 PARENT`。仅适用于至少两个已验证精确入口属于同一已审核父域、无独立分片主机、已启用的普通托管来源。管理 API 不接受新增动态权限。每次取流仍校验 HTTPS、端口和全部 DNS 地址，授权不涵盖父域本身、多级子域、其他插件或不同构建。播放器策略只包含本次选定的实际主机。手动保存精确权限将移除该动态授权。

## 0.13.4 catalog and cover caching

The managed runtime uses a dedicated `HGHUB_STATE_DIR/cache` tree. Run one service per state directory. Use distinct state directories, tokens, private bridge bindings and processes for each environment. The cache namespace includes the directory, account, grant for private requests, plugin installation revision and version, native request arguments and method. A shared service identity alone does not isolate two applications.

The ordinary cache stores allowlisted native data before normalizing response handles. Hits still go through active provider and account checks. Unsupported structures, sensitive fields, restricted items, opaque pagination and playback resolution bypass persistent storage. Private results use grant-scoped memory only for up to five minutes and are purged on revoke. No edge key is issued for private covers. Client responses retain no-store.

POST /v1/manage requires the normal administrator context for the following actions.

- `cacheStats` returns settings plus hits, misses, entries, bytes, memoryBytes, refreshes and coalesced. Counters start at process launch. Entries and bytes describe disk files. Memory bytes count ordinary hot payloads only.
- `cacheConfig` requires enabled, diskMB (32–2048), memoryMB (1–64), coverHours (1–168). Optional searchHours and homeHours range from 1 to 24, detailMinutes from 5 to 1440. Omitted optional fields retain their current values.
- `cacheClear` with expired=true prunes hard-expired entries. With id it clears one ordinary installation. With neither it clears all entries. A cover key epoch change makes old objects unreachable through newly issued keys and does not physically purge remote cache locations.

POST /v1/cover may add cacheKey (64 lowercase hex digits) and coverHours after ticket validation. The caller must revalidate tickets even on hits. Requests forwarded by the Bridge can include X-MyTV-Refresh with value 1 for home, categories and detail. Refresh bypasses stored metadata but may join an identical in-flight fetch. No request changes are needed for older clients.
