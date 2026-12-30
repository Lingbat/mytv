package main

// A2 ECS 媒体出站基线（L0 现状反例测试）。
//
// 目的：把 0.17.0-A2 测量到的 HGhub 当前出站行为固定下来，供 strict-direct
// 迁移对照。这些用例描述的是**现状**（L0 基线），不代表满足 strict-direct；
// strict-direct 迁移后，相关断言应改为「发包前拒绝」或收紧为纯 DNS 治理。
// 详见 docs/architecture/baseline/A2-ecs-media-egress.md（矩阵 E11–E19）。
//
// 全部使用注入 lookup/probe、net.Pipe 的合成 DNS 与本地回环记录，不访问真实网络。

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// 对应矩阵 E11：/v1/resolve → media.resolvePlayback → selectDirect。
// L0 现状：Go 侧对媒体主机只做 DNS 查询（media.go:117 lookup），不发起任何
// HTTP 媒体请求，返回 mode:"direct" 的 URL（media.go:49-141）。
func TestBaselineL0ResolveSelectDirectPerformsDNSLookupOnlyAndReturnsDirect(t *testing.T) {
	s := newService("fake-host", testToken, testProviders())
	lookups := []string{}
	s.lookupIP = func(_ context.Context, host string) ([]net.IPAddr, error) {
		lookups = append(lookups, host)
		return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
	}
	s.run = func(_ context.Context, _ string, _ []byte, _ string, method string, args obj) (obj, error) {
		if method != "media.resolvePlayback" {
			t.Fatalf("unexpected runner method %q", method)
		}
		if args["reason"] != "play" {
			t.Fatalf("resolve reason=%v", args["reason"])
		}
		return obj{"streams": []any{obj{
			"kind": "media", "format": "hls", "url": "https://media.example.com/master.m3u8",
		}}}, nil
	}

	mediaKey := s.put("alice", "source-a", "media", "upstream-media-id-001", "")
	playlistKey := s.put("alice", "source-a", "playlist", "upstream-playlist-id-01", mediaKey)
	episodeKey := s.put("alice", "source-a", "episode", "upstream-episode-id-001", playlistKey)

	w := requestService(s, "POST", "/v1/resolve", "alice",
		`{"provider":"source-a","mediaId":"`+mediaKey+`","playlistId":"`+playlistKey+`","episodeId":"`+episodeKey+`"}`)
	if w.Code != http.StatusOK {
		t.Fatalf("resolve status=%d body=%s", w.Code, w.Body.String())
	}
	response := decodeResponse(t, w)
	if response["mode"] != "direct" || response["format"] != "hls" {
		t.Fatalf("resolve result=%v", response)
	}
	if !strings.Contains(response["url"].(string), "media.example.com") {
		t.Fatalf("unexpected url=%v", response["url"])
	}
	if len(lookups) != 1 || lookups[0] != "media.example.com" {
		t.Fatalf("DNS lookups=%v, want exactly one media.example.com lookup", lookups)
	}
}

// 对应矩阵 E18：/v1/diagnose（管理员诊断）。
// L0 现状：诊断链路经插件宿主完成 home→detail→resolvePlayback 后，用
// net.DefaultResolver（diagnose.go:224）对候选媒体主机做 DNS 查询；不读媒体字节。
func TestBaselineL0DiagnoseUsesDefaultResolverDNSProbeForStreamSelection(t *testing.T) {
	dialTargets := []string{}
	var dialTargetsMu sync.Mutex
	oldResolver := net.DefaultResolver
	net.DefaultResolver = &net.Resolver{PreferGo: true, StrictErrors: true, Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
		dialTargetsMu.Lock()
		dialTargets = append(dialTargets, address)
		dialTargetsMu.Unlock()
		return fakeDNSDial(ctx, network, address)
	}}
	t.Cleanup(func() { net.DefaultResolver = oldResolver })

	p := Provider{ID: "baseline.source", Revision: "rev-1", Managed: true, MediaHosts: []string{"media.example.com"}}
	s := newService("fake-host", testToken, map[string]Provider{p.ID: p})
	s.run = func(_ context.Context, _ string, _ []byte, _ string, method string, _ obj) (obj, error) {
		switch method {
		case "home.getSections":
			return obj{"items": []any{obj{"id": "media-1", "title": "item"}}}, nil
		case "media.getDetail":
			return obj{"playlists": []any{obj{"id": "playlist-1", "episodes": []any{obj{"id": "episode-1"}}}}}, nil
		case "media.resolvePlayback":
			return obj{"streams": []any{obj{"kind": "media", "format": "hls", "url": "https://media.example.com/master.m3u8"}}}, nil
		default:
			t.Fatalf("unexpected runner method %q", method)
			return nil, nil
		}
	}

	r := httptest.NewRequest(http.MethodPost, "/v1/diagnose", strings.NewReader(`{"id":"baseline.source","revision":"rev-1"}`))
	r.Header.Set("X-MyTV-Admin", "1")
	w := httptest.NewRecorder()
	s.diagnoseHTTP(w, r, func(int, string) { t.Fatalf("diagnose failed") })
	if w.Code != http.StatusOK {
		t.Fatalf("diagnose status=%d body=%s", w.Code, w.Body.String())
	}
	var reply diagnoseReply
	if err := json.Unmarshal(w.Body.Bytes(), &reply); err != nil || reply.Code != "ok" {
		t.Fatalf("diagnose reply=%s err=%v", w.Body.String(), err)
	}
	// L0 现状：诊断在选流阶段产生了真实 DNS 拨号出站（经合成 resolver 记录）。
	dialTargetsMu.Lock()
	observedDialTargets := append([]string(nil), dialTargets...)
	dialTargetsMu.Unlock()
	if len(observedDialTargets) == 0 {
		t.Fatal("expected at least one DNS dial during diagnose stream selection")
	}
	for _, target := range observedDialTargets {
		host := target
		if idx := strings.LastIndex(host, ":"); idx > 0 {
			host = host[:idx]
		}
		// DNS 拨号目标是 resolver 服务器；不得直接连到媒体主机名。
		if host == "media.example.com" {
			t.Fatalf("unexpected direct connection to media host: %s", target)
		}
	}
}

// 对应矩阵 E19：/v1/manage → approveCandidate → verifyApprovalHost。
// L0 现状：候选主机准入先做 DNS 查询，再对每个公网地址执行一次 TLS 探测
// （approval.go:159-184 循环；生产实现 probeApprovalHTTPS 拨 ip:443，无 HTTP
// 请求、不读媒体字节，approval.go:185-192）。本用例注入 probe 记录该出站。
func TestBaselineL0ApprovalCandidateVerifiesHostViaDNSAndTLSProbe(t *testing.T) {
	probeCalls := []string{}
	ips := []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}, {IP: net.ParseIP("8.8.4.4")}}
	lookups := []string{}
	lookup := func(_ context.Context, host string) ([]net.IPAddr, error) {
		lookups = append(lookups, host)
		return ips, nil
	}
	probe := func(_ context.Context, host string, ip net.IP) error {
		probeCalls = append(probeCalls, host+"@"+ip.String())
		return nil
	}

	if err := verifyApprovalHostWithProbe(context.Background(), "candidate.example.com", lookup, probe); err != nil {
		t.Fatalf("verifyApprovalHostWithProbe = %v", err)
	}
	if len(lookups) != 1 || lookups[0] != "candidate.example.com" {
		t.Fatalf("DNS lookups=%v", lookups)
	}
	// L0 现状：候选主机按地址逐个探测（生产实现为 TLS 443），首个成功即停止；
	// 全部失败才拒绝（approval.go:180-184 循环、approval.go:184 返回错误）。
	if len(probeCalls) != 1 || probeCalls[0] != "candidate.example.com@8.8.8.8" {
		t.Fatalf("probe calls=%v, want single first-address probe", probeCalls)
	}

	// 准入失败回退：探测全部失败时拒绝候选（approval.go:184 返回错误）。
	probeCalls = probeCalls[:0]
	denied := func(context.Context, string, net.IP) error { return context.DeadlineExceeded }
	if err := verifyApprovalHostWithProbe(context.Background(), "candidate.example.com", lookup, denied); err == nil {
		t.Fatal("expected rejection when every probe fails")
	}
}

// 对应矩阵 E14：目录缓存只存白名单元数据，播放解析不入缓存。
// L0 现状：readCatalog 对 media.resolvePlayback 直接绕过持久缓存
// （cache_runtime.go:182），目录方法（home/search/detail 等）才会入库
// （cache_runtime.go:179-303、cache_metadata.go:17-46）。
func TestBaselineL0CatalogCacheStoresMetadataOnlyAndPlaybackResolutionBypassesCache(t *testing.T) {
	dir := t.TempDir()
	cache, err := newCatalogCache(dir)
	if err != nil {
		t.Fatalf("newCatalogCache: %v", err)
	}
	t.Cleanup(cache.close)

	s := newService("fake-host", testToken, map[string]Provider{
		"c.source": {ID: "c.source", Version: "1.0.0", Revision: "rev-1", Code: []byte("c")},
	})
	s.cache = cache
	calls := []string{}
	s.run = func(_ context.Context, _ string, _ []byte, _ string, method string, _ obj) (obj, error) {
		calls = append(calls, method)
		if method == "home.getSections" {
			return obj{"items": []any{obj{"id": "media-1", "title": "item"}}}, nil
		}
		return obj{"streams": []any{obj{"kind": "media", "format": "hls", "url": "https://media.example.com/master.m3u8"}}}, nil
	}
	p := s.providers["c.source"]

	// 目录元数据：第二次同参调用命中缓存，不重复 invoke。
	if _, err := s.catalogCall(context.Background(), "alice", p, "home.getSections", obj{"limit": 12}, false); err != nil {
		t.Fatalf("catalogCall home: %v", err)
	}
	if _, err := s.catalogCall(context.Background(), "alice", p, "home.getSections", obj{"limit": 12}, false); err != nil {
		t.Fatalf("catalogCall home second: %v", err)
	}
	if strings.Count(strings.Join(calls, ","), "home.getSections") != 1 {
		t.Fatalf("expected one home invocation (cache hit on second), calls=%v", calls)
	}

	// 播放解析：两次调用各 invoke 一次，不入持久缓存。
	for i := 0; i < 2; i++ {
		if _, err := s.catalogCall(context.Background(), "alice", p, "media.resolvePlayback", obj{"mediaId": "m1"}, false); err != nil {
			t.Fatalf("catalogCall resolve #%d: %v", i, err)
		}
	}
	if strings.Count(strings.Join(calls, ","), "media.resolvePlayback") != 2 {
		t.Fatalf("expected two resolve invocations (cache bypass), calls=%v", calls)
	}
}
