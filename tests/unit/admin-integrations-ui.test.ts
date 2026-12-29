import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * 管理后台“AI 与 TMDB”页签的静态 + 纯逻辑测试。
 *
 * app.js 是浏览器原生 ES module（模块顶层会访问 document），因此这里不直接 import；
 * 页面结构用 index.html / app.js 的静态断言覆盖，无 DOM 依赖的纯函数从
 * <integrations-ui-pure> 标记之间取出后求值，验证真正会提交的 payload。
 */

const ROOT = process.cwd();
const app = readFileSync(resolve(ROOT, "public/assets/app.js"), "utf8");
const indexHtml = readFileSync(resolve(ROOT, "public/index.html"), "utf8");
const css = readFileSync(resolve(ROOT, "public/assets/styles.css"), "utf8");

function sectionBetween(source: string, start: string, end: string): string {
  const a = source.indexOf(start);
  expect(a, "missing start marker: " + start).toBeGreaterThanOrEqual(0);
  const b = source.indexOf(end, a + start.length);
  expect(b, "missing end marker: " + end).toBeGreaterThan(a);
  return source.slice(a, b);
}

function templateById(html: string, id: string): string {
  const start = html.indexOf('<template id="' + id + '">');
  expect(start, "missing template: " + id).toBeGreaterThanOrEqual(0);
  const end = html.indexOf("</template>", start);
  expect(end).toBeGreaterThan(start);
  return html.slice(start, end);
}

function inputTagById(template: string, id: string): string {
  const match = template.match(new RegExp('<input\\b[^>]*\\bid="' + id + '"[^>]*>'));
  expect(match, "missing input: " + id).toBeTruthy();
  return match![0];
}

const integrationsTemplate = templateById(indexHtml, "tpl-admin-integrations");
const adminShell = templateById(indexHtml, "tpl-admin");
const adminPage = sectionBetween(
  app,
  "function renderAdminPage()",
  "/* ------------------------------- 管理 · 用户 ------------------------------- */",
);
const integrationsSection = sectionBetween(
  app,
  "/* ------------------------------- 管理 · AI 与 TMDB ------------------------------- */",
  "/* ------------------------------- 启动 ------------------------------- */",
);

/* ========================================================================== *
 * Pure helpers (extracted from app.js, evaluated without a DOM)
 * ========================================================================== */

interface StatusDescription {
  label: string;
  tone: string;
  detail: string;
}

interface IntegrationsPure {
  integrationTrim(value: unknown): string;
  adminTabPath(tab: unknown): string;
  adminInitialTab(search: unknown): string;
  buildTmdbUpdatePayload(input: unknown): Record<string, unknown> | null;
  buildTmdbClearPayload(field: unknown): Record<string, boolean> | null;
  buildAiProviderCreatePayload(input: unknown): Record<string, unknown>;
  buildAiProviderUpdatePayload(input: unknown): Record<string, unknown>;
  buildAiProviderClearKeyPayload(): Record<string, boolean>;
  buildAiProviderActivePayload(active: unknown): Record<string, boolean>;
  describeTmdbStatus(tmdb: unknown, configSecretReady: unknown): StatusDescription;
  describeAiStatus(ai: unknown, configSecretReady: unknown): StatusDescription;
  integrationWarningMessages(warnings: unknown): Array<{ code: string; message: string }>;
}

function readPureBlock(): string {
  const match = /\/\/ <integrations-ui-pure>\n([\s\S]*?)\n\/\/ <\/integrations-ui-pure>/.exec(app);
  expect(match, "app.js 应保留 <integrations-ui-pure> 纯函数区块").toBeTruthy();
  return match![1];
}

const pure = new Function(
  readPureBlock() +
    "\nreturn { integrationTrim, adminTabPath, adminInitialTab, buildTmdbUpdatePayload," +
    " buildTmdbClearPayload, buildAiProviderCreatePayload, buildAiProviderUpdatePayload," +
    " buildAiProviderClearKeyPayload, buildAiProviderActivePayload, describeTmdbStatus," +
    " describeAiStatus, integrationWarningMessages };",
)() as IntegrationsPure;

/* ========================================================================== *
 * Tabs / routing
 * ========================================================================== */

describe("admin integrations tab · navigation", () => {
  it("adds the 'AI 与 TMDB' tab to tpl-admin and keeps the existing tabs", () => {
    const button = adminShell.match(/<button[^>]*\bid="admin-nav-integrations"[\s\S]*?<\/button>/);
    expect(button, "admin-nav-integrations 按钮应存在").toBeTruthy();
    const tag = button![0];
    expect(tag).toContain('role="tab"');
    expect(tag).toContain('data-admin-tab="integrations"');
    expect(tag).toContain('data-testid="admin-nav-integrations"');
    expect(tag).toContain('aria-controls="admin-panel"');
    expect(tag).toContain('admin-tab-label">AI 与 TMDB');
    expect(tag).toContain('admin-tab-desc">供应商与资料凭据');

    for (const tab of ["users", "sources", "health", "settings", "audit"]) {
      expect(adminShell).toContain('data-admin-tab="' + tab + '"');
      expect(adminPage).toContain("tab === '" + tab + "'");
    }
  });

  it("selectTab renders the new panel without removing the existing branches", () => {
    expect(adminPage).toContain("else if (tab === 'integrations') renderIntegrationsTab(panel, { selectTab });");
    expect(adminPage).toContain("if (tab === 'users') renderUsersTab(panel);");
    expect(adminPage).toContain("else if (tab === 'sources') tabCleanup = renderSourcesTab(panel);");
    expect(adminPage).toContain("else if (tab === 'health') renderHealth(panel,h);");
    expect(adminPage).toContain("else if (tab === 'settings') renderSettingsTab(panel);");
    expect(adminPage).toContain("else if (tab === 'audit') renderAuditTab(panel);");
    expect(app).toContain("function renderIntegrationsTab(panel, options = {})");
    expect(app).toContain("const root = fromTemplate('tpl-admin-integrations');");
  });

  it("reads the initial tab from ?tab= and syncs the URL through replaceState", () => {
    expect(adminPage).toContain("selectTab(adminInitialTab(location.search));");
    expect(adminPage).toContain("history.replaceState(null, '', adminTabPath(tab))");
    expect(adminPage).toContain("if (!tabs.some((button) => button.dataset.adminTab === tab)) tab = 'users';");
  });

  it("resolves only known tab ids and defaults to users", () => {
    expect(pure.adminInitialTab("?tab=integrations")).toBe("integrations");
    expect(pure.adminInitialTab("?foo=1&tab=integrations&x=2")).toBe("integrations");
    expect(pure.adminInitialTab("?tab=settings")).toBe("settings");
    expect(pure.adminInitialTab("?tab=users")).toBe("users");
    expect(pure.adminInitialTab("")).toBe("users");
    expect(pure.adminInitialTab("?tab=unknown")).toBe("users");
    expect(pure.adminInitialTab("?tab=<script>")).toBe("users");
    expect(pure.adminInitialTab(null)).toBe("users");
    expect(pure.adminInitialTab(123)).toBe("users");

    expect(pure.adminTabPath("integrations")).toBe("/admin?tab=integrations");
    expect(pure.adminTabPath("sources")).toBe("/admin?tab=sources");
    expect(pure.adminTabPath("users")).toBe("/admin");
    expect(pure.adminTabPath("nope")).toBe("/admin");
  });

  it("redirects a newly initialized admin to the integrations guide and keeps login on /live", () => {
    const setupPage = sectionBetween(app, "function renderSetupPage()", "/* ------------------------------- 播放控制器 ------------------------------- */");
    expect(setupPage).toContain("navigate('/admin?tab=integrations', { replace: true });");
    expect(setupPage).not.toContain("navigate('/live', { replace: true });");
    // 首次初始化仍走同一个 setup API，行为不变。
    expect(setupPage).toContain("apiRequest('/api/auth/setup'");
    expect(setupPage).toContain("await applyAuthPayload(data, {freshSession: true});");
    expect(setupPage).toContain("setupRequired = false;");

    const loginPage = sectionBetween(app, "function renderLoginPage()", "function renderSetupPage()");
    expect(loginPage).toContain("navigate('/live', { replace: true });");
  });
});

/* ========================================================================== *
 * Onboarding guide
 * ========================================================================== */

describe("onboarding guide", () => {
  it("shows a three-step guide at the top of the tab", () => {
    const heading = integrationsTemplate.indexOf('id="integrations-guide"');
    const tmdbCard = integrationsTemplate.indexOf('data-testid="tmdb-card"');
    const aiCard = integrationsTemplate.indexOf('data-testid="ai-card"');
    expect(heading).toBeGreaterThan(0);
    expect(tmdbCard).toBeGreaterThan(heading);
    expect(aiCard).toBeGreaterThan(tmdbCard);

    const guide = integrationsTemplate.slice(heading, tmdbCard);
    expect(guide).toContain("新部署初始化指引");
    expect((guide.match(/<li class="setup-step">/g) || []).length).toBe(3);
    expect(guide).toContain("连接 AI");
    expect(guide).toContain("申请并连接 TMDB");
    expect(guide).toContain("维护视频源");
  });

  it("describes the AI step with compatible providers and a live status badge", () => {
    const guide = integrationsTemplate.slice(
      integrationsTemplate.indexOf('id="integrations-guide"'),
      integrationsTemplate.indexOf('data-testid="tmdb-card"'),
    );
    expect(guide).toContain("DeepSeek");
    expect(guide).toContain("OpenAI");
    expect(guide).toContain("OpenRouter");
    expect(guide).toContain("OpenAI Chat Completions");
    expect(guide).toContain('id="guide-ai-status"');
  });

  it("links the TMDB application page and explains v4 > v3", () => {
    expect(integrationsTemplate).toContain('href="https://www.themoviedb.org/settings/api"');
    expect(integrationsTemplate).toContain('target="_blank" rel="noopener noreferrer"');
    expect(integrationsTemplate).toContain("v4 Read Access Token");
    expect(integrationsTemplate).toContain("v3 API Key");
    expect(integrationsTemplate).toContain("v4 优先");
    expect(integrationsTemplate).toContain('id="guide-tmdb-status"');
  });

  it("offers buttons to the sources and health tabs plus the self-hosting docs", () => {
    expect(integrationsTemplate).toContain('id="guide-goto-sources"');
    expect(integrationsTemplate).toContain('id="guide-goto-health"');
    expect(integrationsTemplate).toContain("前往直播源");
    expect(integrationsTemplate).toContain("前往线路健康");
    expect(integrationsTemplate).toContain('href="https://github.com/Lingbat/mytv/blob/main/docs/SELF-HOSTING.md"');
    expect(integrationsTemplate).toContain("M3U");

    expect(integrationsSection).toContain("guideSourcesBtn.addEventListener('click'");
    expect(integrationsSection).toContain("switchTab('sources')");
    expect(integrationsSection).toContain("guideHealthBtn.addEventListener('click'");
    expect(integrationsSection).toContain("switchTab('health')");
  });

  it("shows CONFIG_SECRET setup instructions without requiring it for GET", () => {
    expect(integrationsTemplate).toContain("CONFIG_SECRET");
    expect(integrationsTemplate).toContain("ENCRYPTION_SECRET");
    expect(integrationsTemplate).toContain("至少 24 个字符");
    expect(integrationsTemplate).toContain("Variables and Secrets");
    expect(integrationsTemplate).toContain(".dev.vars");
    expect(integrationsTemplate).toContain("503");
    expect(integrationsTemplate).toContain('id="integrations-secret-box"');
    expect(integrationsSection).toContain("secretBox.hidden = secretReady();");
    expect(integrationsSection).toContain("void loadStatus(false);");
  });

  it("renders the guide badges from the GET status via the status descriptions", () => {
    expect(integrationsSection).toContain("setStatusBadge(guideTmdbBadge, desc.label, desc.tone);");
    expect(integrationsSection).toContain("setStatusBadge(guideAiBadge, desc.label, desc.tone);");
  });
});

/* ========================================================================== *
 * TMDB card
 * ========================================================================== */

describe("TMDB card", () => {
  it("has password inputs for the v4 token and v3 key with no prefilled value", () => {
    for (const id of ["tmdb-read-token", "tmdb-api-key"]) {
      const tag = inputTagById(integrationsTemplate, id);
      expect(tag, id).toContain('type="password"');
      expect(tag, id).toContain('autocomplete="new-password"');
      expect(tag, id).not.toMatch(/\bvalue\s*=/);
    }
    expect(integrationsTemplate).toContain('for="tmdb-read-token"');
    expect(integrationsTemplate).toContain('for="tmdb-api-key"');
    expect(integrationsTemplate).toContain("留空");
    // “已保存，留空保持不变”只作为占位提示，在读取 hasApiKey 布尔值后由 JS 设置。
    expect(integrationsSection).toContain("已保存，留空保持不变");
  });

  it("explains saved placeholders from booleans only and never writes a secret into the DOM", () => {
    expect(integrationsSection).toContain("tmdbTokenInput.placeholder = hasToken ? '已保存，留空保持不变' : '粘贴 v4 Read Access Token';");
    expect(integrationsSection).toContain("tmdbKeyInput.placeholder = hasKey ? '已保存，留空保持不变' : '粘贴 v3 API Key';");
    expect(integrationsSection).toContain("const hasToken = tmdb.adminReadToken === true;");
    expect(integrationsSection).toContain("const hasKey = tmdb.adminApiKey === true;");
    expect(integrationsSection).not.toMatch(/tmdb\.[a-zA-Z]*(?:token|key|secret)\s*(?:\|\||\?\?)/i);
  });

  it("shows configured / env / decrypt-failure / CONFIG_SECRET states", () => {
    expect(pure.describeTmdbStatus({ configured: true, source: "admin" }, true).label).toBe("已由管理员配置");
    expect(pure.describeTmdbStatus({ configured: true, source: "env" }, true).label).toBe("正在使用环境变量旧配置");
    expect(pure.describeTmdbStatus({ decryptError: true, source: "admin" }, true).label).toBe("解密失败");
    expect(pure.describeTmdbStatus({ configured: false, source: "none" }, false).label).toContain("CONFIG_SECRET");
    expect(pure.describeTmdbStatus({ configured: false, source: "none" }, true).label).toBe("未配置");

    // 解密失败优先于 env 回退，UI 不得暗示环境变量仍在生效。
    const decrypt = pure.describeTmdbStatus(
      { configured: false, source: "admin", decryptError: true, envReadToken: true, envApiKey: true },
      true,
    );
    expect(decrypt.label).toBe("解密失败");
    expect(decrypt.detail).toContain("不会回退");
  });

  it("builds a PATCH payload with only non-empty fields and never mixes clear flags", () => {
    expect(pure.buildTmdbUpdatePayload({ readAccessToken: "", apiKey: "  " })).toBeNull();
    expect(pure.buildTmdbUpdatePayload({})).toBeNull();
    expect(pure.buildTmdbUpdatePayload(null)).toBeNull();

    expect(pure.buildTmdbUpdatePayload({ readAccessToken: "  v4-token  ", apiKey: "" }))
      .toEqual({ readAccessToken: "v4-token" });
    expect(pure.buildTmdbUpdatePayload({ readAccessToken: "", apiKey: "v3-key" }))
      .toEqual({ apiKey: "v3-key" });
    const both = pure.buildTmdbUpdatePayload({ readAccessToken: "v4-token", apiKey: "v3-key" });
    expect(both).toEqual({ readAccessToken: "v4-token", apiKey: "v3-key" });
    expect(JSON.stringify(both)).not.toContain("clear");

    expect(pure.buildTmdbClearPayload("readAccessToken")).toEqual({ clearReadAccessToken: true });
    expect(pure.buildTmdbClearPayload("apiKey")).toEqual({ clearApiKey: true });
    expect(pure.buildTmdbClearPayload("other")).toBeNull();
  });

  it("sends clear through its own PATCH after confirm, with no new value attached", () => {
    expect(integrationsTemplate).toContain('id="tmdb-clear-token-btn"');
    expect(integrationsTemplate).toContain('id="tmdb-clear-key-btn"');
    expect(integrationsTemplate).toContain("清除已保存的 v4 token");
    expect(integrationsTemplate).toContain("清除已保存的 v3 key");

    const tokenHandler = sectionBetween(
      integrationsSection,
      "tmdbClearTokenBtn.addEventListener",
      "tmdbClearKeyBtn.addEventListener",
    );
    expect(tokenHandler).toContain("window.confirm(");
    expect(tokenHandler).toContain("buildTmdbClearPayload('readAccessToken')");
    expect(tokenHandler).toContain("method: 'PATCH'");
    expect(tokenHandler).not.toContain(".value");
    expect(tokenHandler).not.toContain("buildTmdbUpdatePayload");

    const keyHandler = sectionBetween(
      integrationsSection,
      "tmdbClearKeyBtn.addEventListener",
      "/* ----------------------------- AI 供应商",
    );
    expect(keyHandler).toContain("window.confirm(");
    expect(keyHandler).toContain("buildTmdbClearPayload('apiKey')");
    expect(keyHandler).not.toContain(".value");
  });

  it("saves through PATCH, refreshes status and clears both inputs afterwards", () => {
    const saveHandler = sectionBetween(
      integrationsSection,
      "tmdbForm.addEventListener('submit'",
      "tmdbClearTokenBtn.addEventListener",
    );
    expect(saveHandler).toContain("buildTmdbUpdatePayload({");
    expect(saveHandler).toContain("apiRequest(INTEGRATIONS_API + '/tmdb', { method: 'PATCH', body: payload })");
    expect(saveHandler).toContain("if (ok) {");
    expect(saveHandler).toContain("clearTmdbInputs();");
    expect(integrationsSection).toContain("tmdbTokenInput.value = '';");
    expect(integrationsSection).toContain("tmdbKeyInput.value = '';");
  });

  it("explains that clearing the last admin field falls back to env variables", () => {
    expect(integrationsTemplate).toContain("清除最后一个管理员 TMDB 字段后");
    expect(integrationsTemplate).toContain("环境变量");
    expect(integrationsTemplate).toContain("回退使用");
  });
});

/* ========================================================================== *
 * AI providers
 * ========================================================================== */

describe("AI providers card", () => {
  it("shows the saved-key / active / endpoint fields and never a raw key", () => {
    expect(integrationsSection).toContain("API Key 已保存");
    expect(integrationsSection).toContain("未保存 API Key");
    expect(integrationsSection).toContain("h('span', { class: 'badge is-default' }, '当前')");
    expect(integrationsSection).toContain("String(provider.baseUrl || '—')");
    expect(integrationsSection).toContain("String(provider.chatUrl || '—')");
    expect(integrationsSection).toContain("String(provider.model || '—')");
    // 响应里没有明文 key；渲染层只读 hasApiKey 布尔值。
    expect(integrationsSection).not.toMatch(/provider\.(?:apiKey|api_key|key|secret)\b/);
  });

  it("offers add/edit/activate/deactivate/delete actions", () => {
    for (const action of ["activate", "deactivate", "edit", "clear-key", "delete"]) {
      expect(integrationsSection).toContain("'data-ai-action': '" + action + "'");
    }
    expect(integrationsSection).toContain("'设为当前'");
    expect(integrationsSection).toContain("'取消当前'");
    expect(integrationsSection).toContain("'编辑'");
    expect(integrationsSection).toContain("'删除'");
    expect(integrationsSection).toContain("window.confirm('确认删除供应商“'");
    expect(integrationsSection).toContain("未自动启用下一个");
    expect(integrationsSection).toContain("当前没有启用的供应商");
    expect(integrationsSection).toContain("旧环境变量配置");
    expect(integrationsSection).toContain("当前暂无可用 AI");
  });

  it("has the add/edit form with password API key and no chatUrl field", () => {
    for (const id of ["ai-provider-name", "ai-provider-base-url", "ai-provider-model", "ai-provider-api-key"]) {
      expect(integrationsTemplate).toContain('id="' + id + '"');
    }
    const keyInput = inputTagById(integrationsTemplate, "ai-provider-api-key");
    expect(keyInput).toContain('type="password"');
    expect(keyInput).toContain('autocomplete="new-password"');
    expect(keyInput).not.toMatch(/\bvalue\s*=/);
    expect(integrationsTemplate).not.toContain('name="chatUrl"');
    expect(integrationsTemplate).not.toContain("chatUrl");
    expect(integrationsTemplate).toContain("Base URL 会自动补全");
    expect(integrationsTemplate).toContain("/chat/completions");
    expect(integrationsTemplate).toContain("OpenAI Chat Completions");
    expect(integrationsTemplate).toContain("工具调用");
  });

  it("offers DeepSeek / OpenAI / OpenRouter presets that only touch the URL/model", () => {
    expect(integrationsTemplate).toContain('data-ai-preset="deepseek"');
    expect(integrationsTemplate).toContain('data-ai-preset="openai"');
    expect(integrationsTemplate).toContain('data-ai-preset="openrouter"');
    expect(app).toContain("baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat'");
    expect(app).toContain("baseUrl: 'https://api.openai.com/v1'");
    expect(app).toContain("baseUrl: 'https://openrouter.ai/api/v1'");
    const presetHandler = sectionBetween(
      integrationsSection,
      "for (const btn of root.querySelectorAll('[data-ai-preset]')) {",
      "aiList.addEventListener('click'",
    );
    expect(presetHandler).not.toContain("aiApiKeyInput.value =");
  });

  it("distinguishes keep-existing (edit left blank) from clearApiKey", () => {
    const editPayload = pure.buildAiProviderUpdatePayload({
      name: "My AI", baseUrl: "https://api.example.com/v1", model: "m1", apiKey: "",
    });
    expect(editPayload).toEqual({
      name: "My AI", baseUrl: "https://api.example.com/v1", model: "m1",
    });
    expect("apiKey" in editPayload).toBe(false);
    expect("clearApiKey" in editPayload).toBe(false);

    expect(pure.buildAiProviderUpdatePayload({
      name: "My AI", baseUrl: "https://api.example.com/v1", model: "m1", apiKey: "  sk-new  ",
    })).toEqual({
      name: "My AI", baseUrl: "https://api.example.com/v1", model: "m1", apiKey: "sk-new",
    });
    expect(pure.buildAiProviderClearKeyPayload()).toEqual({ clearApiKey: true });
    expect(pure.buildAiProviderActivePayload(true)).toEqual({ active: true });
    expect(pure.buildAiProviderActivePayload(false)).toEqual({ active: false });
    expect(pure.buildAiProviderActivePayload("yes")).toEqual({ active: false });
  });

  it("create payload never includes chatUrl, clearApiKey, or an empty key", () => {
    const created = pure.buildAiProviderCreatePayload({
      name: "  DeepSeek ", baseUrl: " https://api.deepseek.com ", model: " deepseek-chat ",
      apiKey: "   ", chatUrl: "https://evil.example/chat/completions",
      clearApiKey: true,
    });
    expect(created).toEqual({
      name: "DeepSeek", baseUrl: "https://api.deepseek.com", model: "deepseek-chat",
    });
    expect("chatUrl" in created).toBe(false);
    expect("clearApiKey" in created).toBe(false);
    expect("apiKey" in created).toBe(false);

    expect(pure.buildAiProviderCreatePayload({
      name: "X", baseUrl: "https://x.test/v1", model: "m", apiKey: " sk-1 ",
    })).toEqual({ name: "X", baseUrl: "https://x.test/v1", model: "m", apiKey: "sk-1" });
  });

  it("uses distinct API endpoints and methods for create / update / activate / delete", () => {
    expect(integrationsSection).toContain("const INTEGRATIONS_API = '/api/admin/integrations';");
    expect(integrationsSection).toContain("const data = await apiRequest(INTEGRATIONS_API);");
    expect(integrationsSection).toContain("return INTEGRATIONS_API + '/ai/providers/' + encodeURIComponent(id);");
    expect(integrationsSection).toContain("apiRequest(INTEGRATIONS_API + '/ai/providers', { method: 'POST', body: payload })");
    expect(integrationsSection).toContain("apiRequest(providerPath(targetId), { method: 'PATCH', body: payload })");
    expect(integrationsSection).toContain("buildAiProviderUpdatePayload(formValues)");
    expect(integrationsSection).toContain("buildAiProviderCreatePayload(formValues)");
    expect(integrationsSection).toContain("method: 'DELETE'");
  });

  it("clears only the saved key via a separate confirmed action", () => {
    expect(integrationsSection).toContain("如需移除 Key，请使用该供应商上的“清除 API Key”。");
    expect(integrationsSection).toContain("window.confirm('确认清除供应商“' + name + '”已保存的 API Key？");
    expect(integrationsSection).toContain("body: buildAiProviderClearKeyPayload()");
    expect(integrationsTemplate).toContain("ai-provider-api-key-hint");
  });

  it("shows env fallback and missing-active guidance from GET status", () => {
    expect(pure.describeAiStatus({ configured: true, source: "admin", activeProviderId: "a" }, true).label).toBe("已配置");
    const env = pure.describeAiStatus({ configured: true, source: "env", envConfigured: true, activeProviderId: null }, true);
    expect(env.label).toBe("使用环境变量旧配置");
    expect(env.detail).toContain("建议");

    const none = pure.describeAiStatus({ configured: false, source: "none", envConfigured: false, activeProviderId: null }, true);
    expect(none.label).toBe("未配置");

    const missing = pure.describeAiStatus({ configured: false, source: "admin", activeProviderId: "gone" }, true);
    expect(missing.label).toBe("当前供应商不可用");

    const decrypt = pure.describeAiStatus({ configured: false, source: "admin", activeProviderId: "a", decryptError: true }, true);
    expect(decrypt.label).toBe("当前供应商无法解密");

    const noSecret = pure.describeAiStatus({ configured: false, source: "none", activeProviderId: null }, false);
    expect(noSecret.label).toContain("CONFIG_SECRET");
  });
});

/* ========================================================================== *
 * Warnings, security and responsiveness
 * ========================================================================== */

describe("warnings and safety", () => {
  it("maps every documented warning code to readable text and dedupes", () => {
    const codes = [
      "config_secret_missing",
      "tmdb_admin_decrypt_failed",
      "ai_providers_unavailable",
      "ai_active_provider_missing",
      "ai_active_provider_invalid",
      "ai_active_decrypt_failed",
    ];
    const messages = pure.integrationWarningMessages([...codes, "config_secret_missing"]);
    expect(messages).toHaveLength(codes.length);
    expect(messages.map((item) => item.code)).toEqual(codes);
    for (const item of messages) expect(item.message.length).toBeGreaterThan(8);
    expect(messages[0].message).toContain("503");
    expect(pure.integrationWarningMessages(["something_new"])).toEqual([
      { code: "something_new", message: "服务端提示：something_new" },
    ]);
    expect(pure.integrationWarningMessages(undefined)).toEqual([]);
    expect(pure.integrationWarningMessages([null, 4, ""])).toEqual([]);
  });

  it("renders warning codes with textContent-safe h() nodes", () => {
    expect(integrationsSection).toContain("integrationWarningMessages(status && status.warnings)");
    expect(integrationsSection).toContain("h('p', { class: 'warning-box', role: 'note', 'data-warning-code': item.code }, item.message)");
  });

  it("never uses innerHTML or browser storage/logging for integration secrets", () => {
    expect(integrationsSection).not.toContain("innerHTML");
    expect(integrationsSection).not.toContain("outerHTML");
    expect(integrationsSection).not.toContain("insertAdjacentHTML");
    expect(integrationsSection).not.toContain("document.write");
    expect(integrationsSection).not.toMatch(/localStorage|sessionStorage/);
    expect(integrationsSection).not.toMatch(/console\.(?:log|info|warn|error|debug)\s*\(/);
    expect(integrationsTemplate).not.toMatch(/<script/i);
    expect(integrationsTemplate).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it("uses the shared apiRequest (CSRF / same-origin) and handles 401 gracefully", () => {
    expect(integrationsSection).toContain("apiRequest(");
    expect(integrationsSection).not.toContain("fetch(");
    expect(integrationsSection).toContain("if (err instanceof ApiError && err.status === 401) return false;");
  });

  it("disables writes when configSecretReady is false and bypasses 503 messages", () => {
    expect(integrationsSection).toContain("const locked = busy || loading || !secretReady();");
    expect(integrationsSection).toContain("tmdbSaveBtn.disabled = locked;");
    expect(integrationsSection).toContain("aiSubmitBtn.disabled = locked;");
    expect(integrationsSection).toContain("btn.disabled = disabled;");
    expect(integrationsSection).toContain("CONFIG_SECRET 未就绪");
  });

  it("has mobile-friendly CSS for the new cards and form grid", () => {
    expect(css).toContain(".integrations-content");
    expect(css).toContain(".integration-provider");
    expect(css).toContain(".setup-step");
    expect(css).toContain(".integration-form-grid");
    expect(css).toMatch(/@media \(max-width: 760px\) \{[\s\S]*?\.integration-form-grid \{\s*grid-template-columns: 1fr;/);
    expect(css).toMatch(/@media \(max-width: 520px\) \{[\s\S]*?\.integration-provider-meta \{\s*grid-template-columns: 1fr;/);
  });
});
