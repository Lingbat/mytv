package main

import "strings"

func piankuPlaylistCapability(provider, label string) string {
	if provider != "pianku.source" {
		return ""
	}
	label = strings.TrimSpace(label)
	switch label {
	case "自营", "备用线路":
		return "direct"
	case "腾讯", "腾讯视频", "奇异", "爱奇艺", "优酷", "B站", "哔哩哔哩", "芒果TV":
		return "external"
	default:
		return ""
	}
}

// Only issue bound references. Never expose plugin objects or accept raw media IDs.
func (s *service) normalize(user, provider, op string, q map[string]string, raw obj) obj {
	p := s.providers[provider]
	p.ID = provider
	return s.normalizeProvider(user, p, op, q, raw)
}
func (s *service) normalizeProvider(user string, p Provider, op string, q map[string]string, raw obj) obj {
	provider := p.ID
	private := p.Private
	if raw == nil || raw["locked"] == true || (!private && raw["mature"] == true) {
		return nil
	}
	bind := func(kind string, item obj, parent string) string {
		if (!private && item["mature"] == true) || item["locked"] == true {
			return ""
		}
		return s.put(user, provider, kind, str(item["id"]), parent)
	}
	if op == "detail" {
		title := display(raw["title"], 160)
		if title == "" {
			return nil
		}
		lists := []obj{}
		count := 0
		for _, row := range arr(raw["playlists"]) {
			if len(lists) >= 20 || count >= 600 {
				break
			}
			list := as(row)
			key := bind("playlist", list, q["id"])
			if key == "" {
				continue
			}
			episodes := []obj{}
			for _, value := range arr(list["episodes"]) {
				if len(episodes) >= 300 || count >= 600 {
					break
				}
				ep := as(value)
				id := bind("episode", ep, key)
				if id == "" {
					continue
				}
				label := display(ep["label"], 64)
				if label == "" {
					label = display(ep["title"], 64)
				}
				episodes = append(episodes, obj{"id": id, "label": label})
				count++
			}
			if len(episodes) > 0 {
				out := obj{"id": key, "label": display(list["label"], 64), "episodes": episodes}
				if capability := piankuPlaylistCapability(provider, out["label"].(string)); capability != "" {
					out["capability"] = capability
				}
				lists = append(lists, out)
			}
		}
		out := obj{"id": q["id"], "title": title, "playlists": lists}
		if description := metadataDescription(raw); description != "" {
			out["description"] = description
		}
		if year, ok := metadataYear(raw["year"]); ok {
			out["year"] = year
		}
		if cover := metadataCoverTicket(s, user, p, raw); cover != "" {
			out["coverTicket"] = cover
		}
		return out
	}
	result := []obj{}
	seen := map[string]bool{}
	add := func(item obj) {
		if len(result) >= 40 || seen[str(item["id"])] {
			return
		}
		title := display(item["title"], 160)
		kind := "media"
		if op == "categories" {
			kind = "category"
			if title == "" {
				title = display(item["label"], 160)
			}
			if title == "" {
				title = display(item["name"], 160)
			}
		}
		if title == "" {
			return
		}
		id := bind(kind, item, "")
		if id == "" {
			return
		}
		seen[str(item["id"])] = true
		out := obj{"id": id, "title": title}
		if sub := display(item["subtitle"], 160); kind == "media" && sub != "" {
			out["subtitle"] = sub
		}
		result = append(result, out)
	}
	for _, el := range arr(raw["items"]) {
		item := as(el)
		if item["locked"] == true || (!private && item["mature"] == true) {
			continue
		}
		if op == "home" {
			for _, x := range arr(item["items"]) {
				add(as(x))
			}
		} else if op == "categories" && len(arr(item["children"])) > 0 {
			for _, x := range arr(item["children"]) {
				add(as(x))
			}
		} else {
			add(item)
		}
	}
	return obj{"items": result}
}
