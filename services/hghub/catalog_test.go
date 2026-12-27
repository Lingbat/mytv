package main

import "testing"

func catalogProvider(private bool) Provider {
	return Provider{ID: "catalog.source", Name: "Catalog", Version: "1.0.0", Private: private}
}

func TestNormalizeCatalogHomeCapsGroupsItemsAndBindsCursor(t *testing.T) {
	s := newService("", testToken, nil)
	p := catalogProvider(false)
	sections := make([]any, 0, 21)
	for sectionIndex := 0; sectionIndex < 21; sectionIndex++ {
		items := make([]any, 0, 41)
		for itemIndex := 0; itemIndex < 41; itemIndex++ {
			items = append(items, obj{"id": "media-" + string(rune(sectionIndex*41+itemIndex)), "title": "标题"})
		}
		sections = append(sections, obj{
			"id":    "section-" + string(rune(sectionIndex)),
			"title": "分组",
			"items": items,
			"more":  true,
		})
	}
	got := s.normalizeCatalog("alice", p, "home", map[string]string{}, obj{"sections": sections, "next": "upstream-next"})
	groups, ok := got["sections"].([]obj)
	if !ok {
		t.Fatalf("sections type=%T", got["sections"])
	}
	if len(groups) > maxCatalogSections || len(groups) != 10 {
		t.Fatalf("groups=%d want 10 and at most %d", len(groups), maxCatalogSections)
	}
	total := 0
	for _, group := range groups {
		items, ok := group["items"].([]obj)
		if !ok || len(items) > maxCatalogSectionItems {
			t.Fatalf("group items=%T len=%d", group["items"], len(items))
		}
		total += len(items)
		if group["more"] != true {
			t.Fatalf("more=%v", group["more"])
		}
	}
	if total != maxCatalogItems {
		t.Fatalf("total=%d want=%d", total, maxCatalogItems)
	}
	next := str(got["next"])
	if next == "" || next == "upstream-next" {
		t.Fatalf("next=%q", next)
	}
	if s.get(next, "alice", p.ID, "cursor", "home") != "upstream-next" {
		t.Fatal("home cursor was not bound")
	}
	if s.get(next, "bob", p.ID, "cursor", "home") != "" {
		t.Fatal("home cursor crossed user boundary")
	}
}

func TestNormalizeCatalogHomeShowsThreeGroupsOfTwenty(t *testing.T) {
	s := newService("", testToken, nil)
	p := catalogProvider(false)
	sections := make([]any, 0, 3)
	for sectionIndex := 0; sectionIndex < 3; sectionIndex++ {
		items := make([]any, 0, 20)
		for itemIndex := 0; itemIndex < 20; itemIndex++ {
			items = append(items, obj{
				"id":    "visible-" + string(rune(sectionIndex*20+itemIndex)),
				"title": "可见条目",
			})
		}
		sections = append(sections, obj{
			"id":    "visible-section-" + string(rune(sectionIndex)),
			"title": "首页分组",
			"items": items,
		})
	}
	got := s.normalizeCatalog("alice", p, "home", nil, obj{"sections": sections})
	groups, ok := got["sections"].([]obj)
	if !ok || len(groups) != 3 {
		t.Fatalf("groups type=%T len=%d", got["sections"], len(groups))
	}
	for _, group := range groups {
		items, ok := group["items"].([]obj)
		if !ok || len(items) != 20 {
			t.Fatalf("items type=%T len=%d", group["items"], len(items))
		}
	}
}

func TestNormalizeCatalogCategoriesPreservesParentChildShapeAndCaps(t *testing.T) {
	s := newService("", testToken, nil)
	p := catalogProvider(false)
	parents := make([]any, 0, 41)
	for parentIndex := 0; parentIndex < 41; parentIndex++ {
		children := make([]any, 0, 41)
		for childIndex := 0; childIndex < 41; childIndex++ {
			children = append(children, obj{"id": "child-" + string(rune(parentIndex*41+childIndex)), "title": "子项"})
		}
		parents = append(parents, obj{"id": "parent-" + string(rune(parentIndex)), "title": "父项", "children": children})
	}
	got := s.normalizeCatalog("alice", p, "categories", nil, obj{"items": parents})
	items, ok := got["items"].([]obj)
	if !ok || len(items) != maxCatalogCategories {
		t.Fatalf("parents type=%T len=%d", got["items"], len(items))
	}
	for _, parent := range items {
		children, ok := parent["children"].([]obj)
		if !ok || len(children) != maxCatalogChildren {
			t.Fatalf("children type=%T len=%d", parent["children"], len(children))
		}
		if str(parent["id"]) == "parent-0" || str(children[0]["id"]) == "child-0" {
			t.Fatalf("raw category id leaked: parent=%v child=%v", parent["id"], children[0]["id"])
		}
	}
}

func TestCatalogArgsBindsSectionAndCursorToQuery(t *testing.T) {
	s := newService("", testToken, nil)
	p := catalogProvider(false)
	section := s.put("alice", p.ID, "section", "upstream-section", "")
	cursor := s.put("alice", p.ID, "cursor", "upstream-cursor", "section\x00"+section)
	args, ok := s.catalogArgs("alice", p, "section", map[string]string{
		"provider":  p.ID,
		"sectionId": section,
		"cursor":    cursor,
	})
	if !ok || str(args["sectionId"]) != "upstream-section" || str(args["cursor"]) != "upstream-cursor" {
		t.Fatalf("args=%v ok=%v", args, ok)
	}
	if _, ok := s.catalogArgs("bob", p, "section", map[string]string{"sectionId": section}); ok {
		t.Fatal("section handle crossed user boundary")
	}
	otherSection := s.put("alice", p.ID, "section", "other-section", "")
	if _, ok := s.catalogArgs("alice", p, "section", map[string]string{"sectionId": otherSection, "cursor": cursor, "provider": p.ID}); ok {
		t.Fatal("cursor accepted with a mismatched section context")
	}
}

func TestCatalogArgsKeepsOriginalProviderLimits(t *testing.T) {
	s := newService("", testToken, nil)
	p := catalogProvider(false)
	section := s.put("alice", p.ID, "section", "section", "")
	category := s.put("alice", p.ID, "category", "category", "")
	cases := []struct {
		name string
		op   string
		q    map[string]string
		want obj
	}{
		{name: "home", op: "home", q: map[string]string{}, want: obj{"limit": 12}},
		{name: "search", op: "search", q: map[string]string{"query": "test"}, want: obj{"query": "test", "limit": 30}},
		{name: "list", op: "list", q: map[string]string{"categoryId": category}, want: obj{"categoryId": "category", "limit": 30}},
		{name: "section", op: "section", q: map[string]string{"sectionId": section}, want: obj{"sectionId": "section", "limit": 40}},
		{name: "categories", op: "categories", q: map[string]string{}, want: obj{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := s.catalogArgs("alice", p, tc.op, tc.q)
			if !ok || len(got) != len(tc.want) {
				t.Fatalf("args=%v ok=%v want=%v", got, ok, tc.want)
			}
			for key, want := range tc.want {
				if got[key] != want {
					t.Fatalf("args[%q]=%v want=%v", key, got[key], want)
				}
			}
		})
	}
	if _, ok := s.catalogArgs("alice", p, "categories", map[string]string{"cursor": "opaque"}); ok {
		t.Fatal("categories cursor must be rejected")
	}
}

func TestNormalizeCatalogPagePaginatesFortyItemsAndFiltersSensitiveRows(t *testing.T) {
	s := newService("", testToken, nil)
	p := catalogProvider(false)
	values := make([]any, 0, 60)
	for i := 0; i < 60; i++ {
		values = append(values, obj{"id": "media-" + string(rune(i)), "title": "标题", "subtitle": "副标题"})
	}
	values = append(values, obj{"id": "mature", "title": "成人", "mature": true})
	values = append(values, obj{"id": "locked", "title": "锁定", "locked": true})
	got := s.normalizeCatalog("alice", p, "search", map[string]string{"query": "test"}, obj{"items": values, "cursor": "do-not-use", "next": "next-page"})
	items, ok := got["items"].([]obj)
	if !ok || len(items) != maxCatalogPageItems {
		t.Fatalf("items type=%T len=%d", got["items"], len(items))
	}
	if str(items[0]["id"]) == "media-0" || str(items[0]["title"]) != "标题" || str(items[0]["subtitle"]) != "副标题" {
		t.Fatalf("unexpected first item=%v", items[0])
	}
	if next := str(got["next"]); next == "" || next == "next-page" {
		t.Fatalf("next=%q", next)
	}
	if s.get(str(got["next"]), "alice", p.ID, "cursor", "search\x00test") != "next-page" {
		t.Fatal("raw next was not bound")
	}
	withoutNext := s.normalizeCatalog("alice", p, "search", map[string]string{"query": "test"}, obj{"items": values, "cursor": "must-not-be-used"})
	if _, ok := withoutNext["next"]; ok {
		t.Fatal("raw cursor was incorrectly exposed as next")
	}
}
