package main

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func managedSourceCode(id, version string, mature bool) string {
	matureValue := "false"
	if mature {
		matureValue = "true"
	}
	return `export const meta={id:"` + id + `",name:"Managed E2E",version:"` + version + `",protocol:1,mature:` + matureValue + `};
export default hg=>({
  home:{getSections(){return {items:[{id:"s1",title:"Test",layout:"grid",items:[{id:"media-real-` + version + `",title:"Managed item ` + version + `"}]}]};}},
  search:{async search(){const previous=await hg.storage.get("managed-e2e-count");const count=Number(previous||0)+1;await hg.storage.set("managed-e2e-count",count);return {items:[{id:"media-real-` + version + `",title:String(count)}]};}},
  catalog:{getCategories(){return [];},list(){return {items:[]};}},
  media:{getDetail(args){return {id:args.id,title:"Managed detail",playlists:[{id:"playlist-real-1",label:"Season 1",episodes:[{id:"episode-real-1",index:1,label:"Episode 1"}]}]};},resolvePlayback(){return {streams:[]};}}
});`
}

func managedRandomID(t *testing.T) string {
	t.Helper()
	var raw [12]byte
	if _, err := rand.Read(raw[:]); err != nil {
		t.Fatal(err)
	}
	return "managed-" + hex.EncodeToString(raw[:]) + ".source"
}

type managedHTTPClient struct {
	t      *testing.T
	server *service
	user   string
	grant  string
}

func newManagedHTTPClient(t *testing.T, s *service, user string) managedHTTPClient {
	t.Helper()
	return managedHTTPClient{t: t, server: s, user: user}
}

func (c managedHTTPClient) post(path string, body obj, headers map[string]string) (int, obj, string) {
	c.t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		c.t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(raw))
	req.Header.Set("Authorization", "Bearer "+testToken)
	req.Header.Set("X-MyTV-User", c.user)
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	resp := httptest.NewRecorder()
	c.server.ServeHTTP(resp, req)
	var decoded obj
	if err := json.Unmarshal(resp.Body.Bytes(), &decoded); err != nil {
		c.t.Fatalf("path=%s status=%d invalid json: %v body=%s", path, resp.Code, err, resp.Body.String())
	}
	return resp.Code, decoded, resp.Body.String()
}

func (c managedHTTPClient) manage(body obj, private bool) (int, obj) {
	headers := map[string]string{"X-MyTV-Admin": "1"}
	if private {
		body["space"] = "private"
		headers["X-MyTV-Private-Binding"] = c.grant
	}
	status, decoded, _ := c.post("/v1/manage", body, headers)
	return status, decoded
}

func managedSHA(code string) string {
	digest := sha256.Sum256([]byte(code))
	return hex.EncodeToString(digest[:])
}

func managedPlugins(t *testing.T, response obj) []obj {
	t.Helper()
	values, ok := response["plugins"].([]any)
	if !ok {
		t.Fatalf("plugins=%T response=%v", response["plugins"], response)
	}
	plugins := make([]obj, 0, len(values))
	for _, value := range values {
		plugin, ok := value.(map[string]any)
		if !ok {
			t.Fatalf("plugin=%T", value)
		}
		plugins = append(plugins, plugin)
	}
	return plugins
}

func managedPlugin(t *testing.T, response obj, id string) obj {
	t.Helper()
	for _, plugin := range managedPlugins(t, response) {
		if str(plugin["id"]) == id {
			return plugin
		}
	}
	t.Fatalf("plugin %q missing from %v", id, response)
	return nil
}

func managedRequireOK(t *testing.T, status int, response obj) {
	t.Helper()
	if status != http.StatusOK || response["ok"] != true {
		t.Fatalf("status=%d response=%v", status, response)
	}
}

func TestManagedHTTPFullLifecycle(t *testing.T) {
	binary := os.Getenv("HGHUB_TEST_HOST")

	info, err := os.Stat(binary)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 {
		t.Skip("real HGHUB_TEST_HOST is unavailable")
	}

	root := t.TempDir()
	s := newService(binary, testToken, nil)
	if err := s.startManaged(root); err != nil {
		t.Fatal(err)
	}
	defer s.pool.Close()

	admin := newManagedHTTPClient(t, s, "admin-user")
	if status, _ := admin.manage(obj{"action": "list"}, false); status != http.StatusOK {
		t.Fatalf("list status=%d", status)
	}
	if status, _, _ := admin.post("/v1/manage", obj{"action": "list"}, nil); status != http.StatusForbidden {
		t.Fatalf("missing admin header status=%d", status)
	}

	ordinaryID := managedRandomID(t)
	codeV1 := managedSourceCode(ordinaryID, "1.0.0", false)
	previewStatus, preview := admin.manage(obj{"action": "preview", "code": codeV1}, false)
	if previewStatus != http.StatusOK || preview["id"] != ordinaryID || preview["version"] != "1.0.0" || preview["mature"] != false || preview["sha256"] != managedSHA(codeV1) {
		t.Fatalf("preview status=%d response=%v", previewStatus, preview)
	}

	installStatus, install := admin.manage(obj{
		"action": "install", "id": ordinaryID, "code": codeV1, "sha256": managedSHA(codeV1),
		"rating": "normal", "mediaHosts": []string{"media.example.com"}, "revision": "",
	}, false)
	managedRequireOK(t, installStatus, install)
	listedStatus, listed := admin.manage(obj{"action": "list"}, false)
	if listedStatus != http.StatusOK {
		t.Fatalf("list status=%d response=%v", listedStatus, listed)
	}
	plugin := managedPlugin(t, listed, ordinaryID)
	if plugin["enabled"] != false || plugin["private"] != false || str(plugin["version"]) != "1.0.0" || str(plugin["revision"]) == "" {
		t.Fatalf("new install was not disabled: %v", plugin)
	}
	for _, key := range []string{"id", "name", "version", "enabled", "private", "revision", "methods", "mediaHosts", "canRollback"} {
		if _, ok := plugin[key]; !ok {
			t.Fatalf("list plugin missing %q: %v", key, plugin)
		}
	}

	if status, response := admin.manage(obj{"action": "enable", "id": "missing-one.source", "revision": ""}, false); status != http.StatusConflict || response["error"] == nil {
		t.Fatalf("unknown enable status=%d response=%v", status, response)
	}
	if status, response := admin.manage(obj{"action": "remove", "id": "missing-two.source", "revision": ""}, false); status != http.StatusConflict || response["error"] == nil {
		t.Fatalf("unknown remove status=%d response=%v", status, response)
	}

	currentRevision := str(plugin["revision"])
	enableStatus, enable := admin.manage(obj{"action": "enable", "id": ordinaryID, "revision": currentRevision}, false)
	managedRequireOK(t, enableStatus, enable)
	activeStatus, activeList := admin.manage(obj{"action": "list"}, false)
	if activeStatus != http.StatusOK || managedPlugin(t, activeList, ordinaryID)["enabled"] != true {
		t.Fatalf("enable failed status=%d response=%v", activeStatus, activeList)
	}

	if status, response, _ := admin.post("/v1/providers", obj{}, map[string]string{"X-MyTV-Catalog": "2"}); status != http.StatusOK {
		t.Fatalf("ordinary catalog status=%d response=%v", status, response)
	} else if providers, ok := response["providers"].([]any); !ok || len(providers) != 1 {
		t.Fatalf("ordinary catalog response=%v", response)
	} else if methods, ok := as(providers[0])["methods"].([]any); !ok {
		t.Fatalf("catalog method shape response=%v", response)
	} else {
		for _, method := range methods {
			if !allowedHostMethods[str(method)] {
				t.Fatalf("catalog returned unsupported method %q", method)
			}
		}
	}

	handles := map[string]string{}
	alice := newManagedHTTPClient(t, s, "alice")
	search := func(client managedHTTPClient) (string, string) {
		status, response, _ := client.post("/v1/search", obj{"provider": ordinaryID, "query": "needle"}, map[string]string{"X-MyTV-Catalog": "2"})
		if status != http.StatusOK {
			t.Fatalf("search status=%d response=%v", status, response)
		}
		items := arr(response["items"])
		if len(items) != 1 {
			t.Fatalf("search items=%v", response)
		}
		item := as(items[0])
		return str(item["id"]), str(item["title"])
	}
	var aliceFirstTitle string
	handles["alice"], aliceFirstTitle = search(alice)
	if aliceFirstTitle != "1" {
		t.Fatalf("alice initial storage count=%q", aliceFirstTitle)
	}
	if status, response, _ := alice.post("/v1/search", obj{"provider": ordinaryID, "query": "needle"}, map[string]string{"X-MyTV-Catalog": "2"}); status != http.StatusOK || str(as(arr(response["items"])[0])["title"]) != "2" {
		t.Fatalf("alice storage count status=%d response=%v", status, response)
	}
	var bobFirstTitle string
	handles["bob"], bobFirstTitle = search(newManagedHTTPClient(t, s, "bob"))
	if bobFirstTitle != "1" {
		t.Fatalf("bob initial storage count=%q", bobFirstTitle)
	}
	if status, response, _ := newManagedHTTPClient(t, s, "bob").post("/v1/search", obj{"provider": ordinaryID, "query": "needle"}, map[string]string{"X-MyTV-Catalog": "2"}); status != http.StatusOK || str(as(arr(response["items"])[0])["title"]) != "2" {
		t.Fatalf("bob storage count status=%d response=%v", status, response)
	}
	if handles["alice"] == handles["bob"] || handles["alice"] == "" {
		t.Fatalf("user handles were not isolated: %v", handles)
	}
	crossStatus, _, _ := newManagedHTTPClient(t, s, "bob").post("/v1/detail", obj{"provider": ordinaryID, "id": handles["alice"]}, nil)
	if crossStatus != http.StatusBadRequest {
		t.Fatalf("cross-user handle status=%d", crossStatus)
	}

	// Reopening the same state root keeps the manager state and starts a new pool.
	s.pool.Close()
	restarted := newService(binary, testToken, nil)
	if err := restarted.startManaged(root); err != nil {
		t.Fatal(err)
	}
	defer restarted.pool.Close()
	restartedAdmin := newManagedHTTPClient(t, restarted, "admin-user")
	if status, response := restartedAdmin.manage(obj{"action": "list"}, false); status != http.StatusOK || managedPlugin(t, response, ordinaryID)["enabled"] != true {
		t.Fatalf("restart lost enabled state status=%d response=%v", status, response)
	}
	restartedAlice := newManagedHTTPClient(t, restarted, "alice")
	statusAfterRestart, afterRestart, _ := restartedAlice.post("/v1/search", obj{"provider": ordinaryID, "query": "needle"}, map[string]string{"X-MyTV-Catalog": "2"})
	if statusAfterRestart != http.StatusOK || str(as(arr(afterRestart["items"])[0])["title"]) != "3" {
		t.Fatalf("storage did not resume at 3 after restart status=%d response=%v", statusAfterRestart, afterRestart)
	}
	preUpdateHandle := str(as(arr(afterRestart["items"])[0])["id"])
	detailStatus, detail, _ := restartedAlice.post("/v1/detail", obj{"provider": ordinaryID, "id": preUpdateHandle}, nil)
	if detailStatus != http.StatusOK || detail["title"] != "Managed detail" {
		t.Fatalf("valid detail status=%d response=%v", detailStatus, detail)
	}
	playlists := arr(detail["playlists"])
	if len(playlists) != 1 || len(arr(as(playlists[0])["episodes"])) != 1 {
		t.Fatalf("detail playlists=%v", detail)
	}

	codeV2 := managedSourceCode(ordinaryID, "2.0.0", false)
	_, currentList := restartedAdmin.manage(obj{"action": "list"}, false)
	oldPlugin := managedPlugin(t, currentList, ordinaryID)
	oldHandle := preUpdateHandle
	updateStatus, update := restartedAdmin.manage(obj{
		"action": "install", "id": ordinaryID, "code": codeV2, "sha256": managedSHA(codeV2),
		"rating": "normal", "mediaHosts": []string{"media.example.com"}, "revision": str(oldPlugin["revision"]),
	}, false)
	managedRequireOK(t, updateStatus, update)
	updatedStatus, updatedList := restartedAdmin.manage(obj{"action": "list"}, false)
	updatedPlugin := managedPlugin(t, updatedList, ordinaryID)
	if updatedStatus != http.StatusOK || updatedPlugin["enabled"] != true || updatedPlugin["version"] != "2.0.0" || updatedPlugin["revision"] == oldPlugin["revision"] {
		t.Fatalf("update failed status=%d response=%v", updatedStatus, updatedList)
	}
	if status, _, _ := newManagedHTTPClient(t, restarted, "alice").post("/v1/detail", obj{"provider": ordinaryID, "id": oldHandle}, nil); status != http.StatusBadRequest {
		t.Fatalf("old handle survived update status=%d", status)
	}

	newStatus, newHome, _ := newManagedHTTPClient(t, restarted, "alice").post("/v1/search", obj{"provider": ordinaryID, "query": "needle"}, map[string]string{"X-MyTV-Catalog": "2"})
	if newStatus != http.StatusOK || len(arr(newHome["items"])) != 1 {
		t.Fatalf("new home status=%d response=%v", newStatus, newHome)
	}
	newHandle := str(as(arr(newHome["items"])[0])["id"])
	rollbackStatus, rollback := restartedAdmin.manage(obj{"action": "rollback", "id": ordinaryID, "revision": str(updatedPlugin["revision"])}, false)
	managedRequireOK(t, rollbackStatus, rollback)
	rolledStatus, rolledList := restartedAdmin.manage(obj{"action": "list"}, false)
	rolledPlugin := managedPlugin(t, rolledList, ordinaryID)
	if rolledStatus != http.StatusOK || rolledPlugin["version"] != "1.0.0" || rolledPlugin["revision"] == updatedPlugin["revision"] {
		t.Fatalf("rollback failed status=%d response=%v", rolledStatus, rolledList)
	}
	if status, _, _ := newManagedHTTPClient(t, restarted, "alice").post("/v1/detail", obj{"provider": ordinaryID, "id": newHandle}, nil); status != http.StatusBadRequest {
		t.Fatalf("new-generation handle survived rollback status=%d", status)
	}
	rolledStatus2, rolledHome, _ := newManagedHTTPClient(t, restarted, "alice").post("/v1/search", obj{"provider": ordinaryID, "query": "needle"}, map[string]string{"X-MyTV-Catalog": "2"})
	if rolledStatus2 != http.StatusOK || len(arr(rolledHome["items"])) != 1 {
		t.Fatalf("rolled-back search status=%d response=%v", rolledStatus2, rolledHome)
	}
	rolledHandle := str(as(arr(rolledHome["items"])[0])["id"])
	rolledDetailStatus, rolledDetail, _ := newManagedHTTPClient(t, restarted, "alice").post("/v1/detail", obj{"provider": ordinaryID, "id": rolledHandle}, nil)
	if rolledDetailStatus != http.StatusOK || rolledDetail["title"] != "Managed detail" {
		t.Fatalf("rolled-back detail status=%d response=%v", rolledDetailStatus, rolledDetail)
	}

	if status, response := restartedAdmin.manage(obj{"action": "disable", "id": ordinaryID, "revision": str(rolledPlugin["revision"])}, false); status != http.StatusOK || response["ok"] != true {
		t.Fatalf("disable status=%d response=%v", status, response)
	}
	if status, _, _ := newManagedHTTPClient(t, restarted, "alice").post("/v1/detail", obj{"provider": ordinaryID, "id": rolledHandle}, nil); status == http.StatusOK {
		t.Fatal("disabled source accepted an old handle")
	}
	disabledStatus, disabledList := restartedAdmin.manage(obj{"action": "list"}, false)
	disabledPlugin := managedPlugin(t, disabledList, ordinaryID)
	if disabledStatus != http.StatusOK || disabledPlugin["enabled"] != false {
		t.Fatalf("disable did not persist status=%d response=%v", disabledStatus, disabledList)
	}
	if status, response := restartedAdmin.manage(obj{"action": "enable", "id": ordinaryID, "revision": str(disabledPlugin["revision"])}, false); status != http.StatusOK || response["ok"] != true {
		t.Fatalf("re-enable status=%d response=%v", status, response)
	}
	if status, _, _ := newManagedHTTPClient(t, restarted, "alice").post("/v1/detail", obj{"provider": ordinaryID, "id": rolledHandle}, nil); status == http.StatusOK {
		t.Fatal("re-enabled source accepted a pre-disable handle")
	}

	if status, response := restartedAdmin.manage(obj{"action": "install", "id": ordinaryID, "code": managedSourceCode(ordinaryID, "3.0.0", false), "sha256": managedSHA(managedSourceCode(ordinaryID, "3.0.0", false)), "rating": "normal", "mediaHosts": []string{"media.example.com"}, "revision": "bad"}, false); status != http.StatusConflict || response["error"] == nil {
		t.Fatalf("stale update status=%d response=%v", status, response)
	}
	if got := managedPlugin(t, func() obj { _, response := restartedAdmin.manage(obj{"action": "list"}, false); return response }(), ordinaryID); got["version"] != "1.0.0" {
		t.Fatalf("failed update changed version: %v", got)
	}

	_, reenabledList := restartedAdmin.manage(obj{"action": "list"}, false)
	reenabledPlugin := managedPlugin(t, reenabledList, ordinaryID)
	removeStatus, remove := restartedAdmin.manage(obj{"action": "remove", "id": ordinaryID, "revision": str(reenabledPlugin["revision"])}, false)
	managedRequireOK(t, removeStatus, remove)
	if status, response := restartedAdmin.manage(obj{"action": "list"}, false); status != http.StatusOK || len(managedPlugins(t, response)) != 0 {
		t.Fatalf("remove failed status=%d response=%v", status, response)
	}
}

func TestManagedHTTPPrivateManagementRequiresScope(t *testing.T) {
	binary := os.Getenv("HGHUB_TEST_HOST")

	info, err := os.Stat(binary)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 {
		t.Skip("real HGHUB_TEST_HOST is unavailable")
	}
	s := newService(binary, testToken, nil)
	if err := s.startManaged(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer s.pool.Close()
	client := newManagedHTTPClient(t, s, "private-admin")
	client.grant = strings.Repeat("p", 43)
	privateID := managedRandomID(t)
	code := managedSourceCode(privateID, "1.0.0", true)
	sha := managedSHA(code)
	if status, response := client.manage(obj{"action": "install", "id": privateID, "code": code, "sha256": sha, "rating": "adult", "mediaHosts": []string{"media.example.com"}, "revision": ""}, false); status != http.StatusBadRequest || response["error"] == nil {
		t.Fatalf("private install without scope status=%d response=%v", status, response)
	}
	status, response := client.manage(obj{"action": "install", "id": privateID, "code": code, "sha256": sha, "rating": "adult", "mediaHosts": []string{"media.example.com"}, "revision": ""}, true)
	managedRequireOK(t, status, response)
	if status, response := client.manage(obj{"action": "list"}, false); status != http.StatusOK || len(managedPlugins(t, response)) != 0 {
		t.Fatalf("private source leaked to ordinary list status=%d response=%v", status, response)
	}
	if status, response := client.manage(obj{"action": "list"}, true); status != http.StatusOK || managedPlugin(t, response, privateID)["private"] != true {
		t.Fatalf("private list failed status=%d response=%v", status, response)
	}
}
