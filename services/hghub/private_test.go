package main

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPrivateCatalogGrantIsolation(t *testing.T) {
	ps := testProviders()
	p := ps["source-b"]
	p.Private = true
	ps[p.ID] = p
	s := newService("", testToken, ps)
	calls := 0
	s.run = func(_ context.Context, _ string, _ []byte, _, method string, _ obj) (obj, error) {
		calls++
		if method == "media.getDetail" {
			return obj{"title": "private", "mature": true}, nil
		}
		return obj{"items": []any{obj{"id": "one", "title": "private", "mature": true}, obj{"id": "two", "title": "locked", "locked": true}}}, nil
	}
	a, b := strings.Repeat("a", 43), strings.Repeat("b", 43)
	call := func(op, grant, body string, status int) string {
		t.Helper()
		r := httptest.NewRequest("POST", "/v1/"+op, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+testToken)
		r.Header.Set("X-MyTV-User", "alice")
		if grant != "" {
			r.Header.Set("X-MyTV-Private-Binding", grant)
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s status %d want %d: %s", op, w.Code, status, w.Body.String())
		}
		return w.Body.String()
	}
	if strings.Contains(call("providers", "", "{}", 200), "source-b") {
		t.Fatal("private source in public catalog")
	}
	call("providers", "", `{"space":"private"}`, 403)
	call("providers", "short", `{"space":"private"}`, 403)
	if strings.Contains(call("providers", a, `{"space":"private"}`, 200), "source-a") {
		t.Fatal("mixed catalog")
	}
	call("search", "", `{"provider":"source-b","query":"test"}`, 404)
	call("home", a, `{"provider":"source-a","space":"private"}`, 404)
	if calls != 0 {
		t.Fatal("rejected requests executed plugins")
	}
	if strings.Contains(call("search", "", `{"provider":"source-a","query":"test"}`, 200), "private") {
		t.Fatal("private result leaked")
	}
	out := call("search", a, `{"provider":"source-b","space":"private","query":"test"}`, 200)
	var results struct{ Items []struct{ ID string } }
	if json.Unmarshal([]byte(out), &results) != nil || len(results.Items) != 1 || results.Items[0].ID == "" || strings.Contains(out, "locked") {
		t.Fatal(out)
	}
	body := `{"space":"private","provider":"source-b","id":"` + results.Items[0].ID + `"}`
	call("detail", b, body, 400)
	call("detail", "", body, 403)
	call("detail", a, body, 200)
}

func TestPrivateBuildCannotBeRelabelled(t *testing.T) {
	dir := t.TempDir()
	putCode(t, dir, "p.js", "fixture")
	for id := range privateBuilds {
		e := entryFor(id, "1.0.0", "p.js", "fixture")
		for _, rating := range []string{"normal", "adult"} {
			e.Rating = rating
			if _, err := loadRegistry(putTestRegistry(t, dir, []testEntry{e})); err == nil {
				t.Fatal("unreviewed build or relabelled source accepted")
			}
		}
	}
}
