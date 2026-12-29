package main

import "strings"

const (
	maxCatalogSections     = 20
	maxCatalogSectionItems = 40
	maxCatalogItems        = 400
	maxCatalogCategories   = 40
	maxCatalogChildren     = 40
	maxCatalogPageItems    = 40
)

// catalogArgs converts client handles to provider arguments. It deliberately
// takes the selected provider instead of reading service-wide provider state.
func (s *service) catalogArgs(user string, p Provider, op string, q map[string]string) (obj, bool) {
	if user == "" || p.ID == "" {
		return nil, false
	}
	if !catalogQueryKeysValid(q, op) {
		return nil, false
	}
	args := obj{}
	switch op {
	case "home":
		args["limit"] = 12
	case "search":
		query := strings.TrimSpace(q["query"])
		if query == "" || len([]rune(query)) > 80 {
			return nil, false
		}
		args["query"] = query
		args["limit"] = 30
	case "list":
		category := s.get(q["categoryId"], user, p.ID, "category", "")
		if category == "" {
			return nil, false
		}
		args["categoryId"] = category
		args["limit"] = 30
	case "categories":
		// The original catalog.getCategories receives no pagination limit.
	case "section":
		section := s.get(q["sectionId"], user, p.ID, "section", "")
		if section == "" {
			return nil, false
		}
		args["sectionId"] = section
		args["limit"] = maxCatalogPageItems
	default:
		return nil, false
	}

	if cursor := q["cursor"]; cursor != "" {
		parent := catalogCursorContext(op, q)
		value := s.get(cursor, user, p.ID, "cursor", parent)
		if value == "" {
			return nil, false
		}
		args["cursor"] = value
	}
	return args, true
}

func catalogQueryKeysValid(q map[string]string, op string) bool {
	if q == nil {
		return false
	}
	allowed := map[string]bool{"provider": true}
	switch op {
	case "home":
		allowed["cursor"] = true
	case "search":
		allowed["cursor"] = true
		allowed["query"] = true
	case "list":
		allowed["cursor"] = true
		allowed["categoryId"] = true
	case "section":
		allowed["cursor"] = true
		allowed["sectionId"] = true
	case "categories":
	default:
		return false
	}
	for key := range q {
		if !allowed[key] {
			return false
		}
	}
	return true
}

func catalogCursorContext(op string, q map[string]string) string {
	switch op {
	case "search":
		return op + "\x00" + strings.TrimSpace(q["query"])
	case "list":
		return op + "\x00" + q["categoryId"]
	case "section":
		return op + "\x00" + q["sectionId"]
	default:
		return op
	}
}

// normalizeCatalog exposes only display fields and opaque service handles.
// The selected provider is passed in so private filtering remains scoped to the
// request and does not depend on mutable shared provider maps.
func (s *service) normalizeCatalog(user string, p Provider, op string, q map[string]string, raw obj) obj {
	if raw == nil {
		return nil
	}
	if raw["locked"] == true || (!p.Private && raw["mature"] == true) {
		return nil
	}
	switch op {
	case "home":
		return s.normalizeCatalogHome(user, p, raw)
	case "categories":
		return s.normalizeCatalogCategories(user, p, raw)
	case "search", "list", "section":
		return s.normalizeCatalogPage(user, p, op, q, raw)
	default:
		return nil
	}
}

func (s *service) normalizeCatalogHome(user string, p Provider, raw obj) obj {
	sections := catalogArray(raw["sections"])
	if len(sections) == 0 {
		sections = catalogArray(raw["items"])
	}
	out := []obj{}
	total := 0
	for _, value := range sections {
		if len(out) >= maxCatalogSections || total >= maxCatalogItems {
			break
		}
		section := as(value)
		if section == nil || section["locked"] == true || (!p.Private && section["mature"] == true) {
			continue
		}
		sectionID := str(section["id"])
		if sectionID == "" {
			sectionID = str(section["sectionId"])
		}
		if sectionID == "" {
			continue
		}
		sectionKey := s.put(user, p.ID, "section", sectionID, "")
		if sectionKey == "" {
			continue
		}
		title := display(section["title"], 160)
		if title == "" {
			title = display(section["label"], 160)
		}
		if title == "" {
			continue
		}
		items := []obj{}
		for _, itemValue := range catalogArray(section["items"]) {
			if len(items) >= maxCatalogSectionItems || total >= maxCatalogItems {
				break
			}
			if item := s.catalogMediaItem(user, p, as(itemValue), ""); item != nil {
				items = append(items, item)
				total++
			}
		}
		if len(items) == 0 {
			continue
		}
		more := section["more"] == true || len(catalogArray(section["items"])) > maxCatalogSectionItems
		out = append(out, obj{"id": sectionKey, "title": title, "items": items, "more": more})
	}
	result := obj{"items": []obj{}}
	if len(out) > 0 {
		result["sections"] = out
	}
	if next := s.catalogNext(user, p, "home", raw); next != "" {
		result["next"] = next
	}
	return result
}

func (s *service) normalizeCatalogCategories(user string, p Provider, raw obj) obj {
	parents := []obj{}
	for _, value := range catalogArray(raw["items"]) {
		if len(parents) >= maxCatalogCategories {
			break
		}
		item := as(value)
		if item == nil || item["locked"] == true || (!p.Private && item["mature"] == true) {
			continue
		}
		key := s.catalogCategoryKey(user, p, item, "")
		if key == "" {
			continue
		}
		title := catalogTitle(item)
		if title == "" {
			continue
		}
		parent := obj{"id": key, "title": title}
		children := []obj{}
		for _, childValue := range catalogArray(item["children"]) {
			if len(children) >= maxCatalogChildren {
				break
			}
			child := as(childValue)
			if child == nil || child["locked"] == true || (!p.Private && child["mature"] == true) {
				continue
			}
			childKey := s.catalogCategoryKey(user, p, child, "")
			childTitle := catalogTitle(child)
			if childKey != "" && childTitle != "" {
				children = append(children, obj{"id": childKey, "title": childTitle})
			}
		}
		if len(children) > 0 {
			parent["children"] = children
		}
		parents = append(parents, parent)
	}
	result := obj{"items": parents}
	return result
}

func (s *service) normalizeCatalogPage(user string, p Provider, op string, q map[string]string, raw obj) obj {
	items := []obj{}
	seen := map[string]bool{}
	for _, value := range catalogArray(raw["items"]) {
		if len(items) >= maxCatalogPageItems {
			break
		}
		item := as(value)
		if item == nil || item["locked"] == true || (!p.Private && item["mature"] == true) {
			continue
		}
		id := str(item["id"])
		if id == "" || seen[id] {
			continue
		}
		out := s.catalogMediaItem(user, p, item, "")
		if out == nil {
			continue
		}
		seen[id] = true
		items = append(items, out)
	}
	result := obj{"items": items}
	context := catalogCursorContext(op, q)
	if next := s.catalogNext(user, p, context, raw); next != "" {
		result["next"] = next
	}
	return result
}

func (s *service) catalogMediaItem(user string, p Provider, item obj, parent string) obj {
	if item == nil || item["locked"] == true || (!p.Private && item["mature"] == true) {
		return nil
	}
	id := str(item["id"])
	title := display(item["title"], 160)
	if title == "" {
		title = display(item["label"], 160)
	}
	if id == "" || title == "" {
		return nil
	}
	key := s.put(user, p.ID, "media", id, parent)
	if key == "" {
		return nil
	}
	out := obj{"id": key, "title": title}
	if subtitle := display(item["subtitle"], 160); subtitle != "" {
		out["subtitle"] = subtitle
	}
	if cover := metadataCoverTicket(s, user, p, item); cover != "" {
		out["coverTicket"] = cover
	}
	if summary := metadataSummary(item); summary != "" {
		out["summary"] = summary
	}
	if year, ok := metadataYear(item["year"]); ok {
		out["year"] = year
	}
	return out
}

func (s *service) catalogCategoryKey(user string, p Provider, item obj, parent string) string {
	id := str(item["id"])
	if id == "" {
		return ""
	}
	return s.put(user, p.ID, "category", id, parent)
}

func (s *service) catalogNext(user string, p Provider, context string, raw obj) string {
	value := str(raw["next"])
	if value == "" {
		return ""
	}
	return s.put(user, p.ID, "cursor", value, context)
}

func catalogTitle(item obj) string {
	title := display(item["title"], 160)
	if title == "" {
		title = display(item["label"], 160)
	}
	if title == "" {
		title = display(item["name"], 160)
	}
	return title
}

func catalogArray(value any) []any {
	if values, ok := value.([]any); ok {
		return values
	}
	if values, ok := value.([]obj); ok {
		result := make([]any, len(values))
		for i := range values {
			result[i] = values[i]
		}
		return result
	}
	return nil
}
