package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestHostIntegrationServiceMappings(t *testing.T) {
	binary := os.Getenv("HGHUB_TEST_HOST")
	if binary == "" {
		t.Skip("HGHUB_TEST_HOST is not set")
	}
	info, err := os.Stat(binary)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 {
		t.Skip("HGHUB_TEST_HOST is missing or not executable")
	}

	const providerID = "fixture.source"
	const categoryID = "category-real-id-0001"
	const homeMediaID = "home-media-real-id-001"
	const searchMediaID = "search-media-real-id-01"
	const listMediaID = "list-media-real-id-001"
	code := []byte(`export const meta={id:"fixture.source",name:"Local integration fixture",version:"1.0.0",protocol:1,mature:false};
function requireArgs(ok){if(!ok)throw new Error("fixture args mismatch");}
function media(id,title){return {id,title};}
export default ()=>({
  home:{getSections(args){requireArgs(args.limit===12);return {items:[{id:"featured",title:"Featured",layout:"grid",items:[media("home-media-real-id-001","Home fixture item")]}]};}},
  search:{search(args){requireArgs(args.query==="needle"&&args.limit===30);return {items:[media("search-media-real-id-01","Search fixture item")]};}},
  catalog:{getCategories(args){requireArgs(Object.keys(args).length===0);return [{id:"category-real-id-0001",label:"Fixture category"}];},list(args){requireArgs(args.categoryId==="category-real-id-0001"&&args.limit===30);return {items:[media("list-media-real-id-001","List fixture item")]};}},
  media:{getDetail(args){requireArgs(args.id==="home-media-real-id-001");return {id:args.id,title:"Detail fixture item",playlists:[{id:"playlist-real-id-001",label:"Fixture playlist",episodes:[{id:"episode-real-id-0001",index:1,label:"Fixture episode"}]}]};},resolvePlayback(args){requireArgs(args.mediaId==="home-media-real-id-001"&&args.playlistId==="playlist-real-id-001"&&args.episodeId==="episode-real-id-0001"&&args.reason==="play");return {streams:[{url:"https://127.0.0.1/no-network-fixture.mp4",format:"progressive"}]};}}
});`)
	provider := Provider{ID: providerID, Name: "Local fixture", Version: "1.0.0", Code: code, MediaHosts: []string{"media.example.invalid"}}
	s := newService(binary, testToken, map[string]Provider{providerID: provider})

	request := func(path string, params map[string]string) *httptest.ResponseRecorder {
		t.Helper()
		body, err := json.Marshal(params)
		if err != nil {
			t.Fatal(err)
		}
		return requestService(s, http.MethodPost, path, "integration-user", string(body))
	}
	assertItems := func(name string, response *httptest.ResponseRecorder, expectedTitle string) map[string]any {
		t.Helper()
		if response.Code != http.StatusOK {
			t.Fatalf("%s status=%d body=%s", name, response.Code, response.Body.String())
		}
		items := arr(decodeResponse(t, response)["items"])
		if len(items) != 1 || str(as(items[0])["title"]) != expectedTitle {
			t.Fatalf("%s items=%v", name, items)
		}
		return as(items[0])
	}

	category := assertItems("categories", request("/v1/categories", map[string]string{"provider": providerID}), "Fixture category")
	homeItem := assertItems("home", request("/v1/home", map[string]string{"provider": providerID}), "Home fixture item")
	searchItem := assertItems("search", request("/v1/search", map[string]string{"provider": providerID, "query": "needle"}), "Search fixture item")
	listItem := assertItems("list", request("/v1/list", map[string]string{"provider": providerID, "categoryId": str(category["id"])}), "List fixture item")
	for name, item := range map[string]map[string]any{"home": homeItem, "search": searchItem, "list": listItem} {
		if id := str(item["id"]); len(id) < 16 || id == homeMediaID || id == searchMediaID || id == listMediaID {
			t.Fatalf("%s did not return an opaque service handle: %q", name, id)
		}
	}

	detailResponse := request("/v1/detail", map[string]string{"provider": providerID, "id": str(homeItem["id"])})
	if detailResponse.Code != http.StatusOK {
		t.Fatalf("detail status=%d body=%s", detailResponse.Code, detailResponse.Body.String())
	}
	detail := decodeResponse(t, detailResponse)
	if detail["title"] != "Detail fixture item" {
		t.Fatalf("detail response=%v", detail)
	}
	playlists := arr(detail["playlists"])
	if len(playlists) != 1 {
		t.Fatalf("detail playlists=%v", playlists)
	}
	playlist := as(playlists[0])
	episodes := arr(playlist["episodes"])
	if len(episodes) != 1 {
		t.Fatalf("detail episodes=%v", episodes)
	}
	episode := as(episodes[0])
	if len(str(playlist["id"])) < 16 || len(str(episode["id"])) < 16 {
		t.Fatalf("detail did not map opaque handles: playlist=%v episode=%v", playlist, episode)
	}

	resolve := request("/v1/resolve", map[string]string{
		"provider": providerID, "mediaId": str(homeItem["id"]),
		"playlistId": str(playlist["id"]), "episodeId": str(episode["id"]),
	})
	if resolve.Code != http.StatusUnprocessableEntity || !strings.Contains(resolve.Body.String(), "unsupported") {
		t.Fatalf("loopback resolve should fail safely without network: status=%d body=%s", resolve.Code, resolve.Body.String())
	}

	if got := request("/v1/search", map[string]string{"provider": providerID, "query": strings.Repeat("x", 81)}); got.Code != http.StatusBadRequest {
		t.Fatalf("invalid search query status=%d body=%s", got.Code, got.Body.String())
	}
	if got := request("/v1/list", map[string]string{"provider": providerID, "categoryId": "raw-upstream-category-id"}); got.Code != http.StatusBadRequest {
		t.Fatalf("unbound category id status=%d body=%s", got.Code, got.Body.String())
	}
	if got := request("/v1/detail", map[string]string{"provider": providerID, "id": "raw-upstream-media-id"}); got.Code != http.StatusBadRequest {
		t.Fatalf("unbound media id status=%d body=%s", got.Code, got.Body.String())
	}
}
