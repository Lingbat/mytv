package main

import (
	"math"
	"reflect"
	"strings"
	"time"
)

type cacheValueKind uint8

const (
	cacheText cacheValueKind = iota + 1
	cacheID
	cacheNumber
	cacheBool
	cacheCover
	cacheTextList
	cacheMediaList
	cacheSectionList
	cacheCategoryList
	cachePlaylistList
	cacheAuthor
	cacheEpisodeList
	cacheCursor
)

type cacheSchema map[string]cacheValueKind

var cacheMediaSchema = cacheSchema{
	"id": cacheID, "mediaId": cacheID, "sourceId": cacheID, "categoryId": cacheID,
	"sectionId": cacheID, "parentId": cacheID, "entryEpisodeId": cacheID,
	"title": cacheText, "titleZh": cacheText, "titleEn": cacheText, "name": cacheText,
	"label": cacheText, "subtitle": cacheText, "summary": cacheText,
	"description": cacheText, "overview": cacheText, "year": cacheNumber,
	"type": cacheText, "kind": cacheText, "category": cacheText,
	"area": cacheText, "region": cacheText, "language": cacheText,
	"director": cacheText, "actor": cacheText, "actors": cacheText,
	"remarks": cacheText, "update": cacheText, "status": cacheText,
	"license": cacheText, "attribution": cacheText,
	"durationSec": cacheNumber, "episodeCount": cacheNumber, "totalEpisodes": cacheNumber,
	"width": cacheNumber, "height": cacheNumber, "fps": cacheNumber, "score": cacheNumber,
	"finished": cacheBool, "completed": cacheBool, "isFinished": cacheBool,
	"isCompleted": cacheBool, "isEnd": cacheBool, "cover": cacheCover,
	"image": cacheCover, "poster": cacheCover, "thumbnail": cacheCover,
	"coverUrl": cacheCover, "imageUrl": cacheCover,
	"tags": cacheTextList, "genres": cacheTextList,
	"author": cacheAuthor, "playlists": cachePlaylistList,
}

var cacheSectionSchema = cacheSchema{
	"id": cacheID, "sectionId": cacheID, "title": cacheText, "label": cacheText,
	"name": cacheText, "subtitle": cacheText, "more": cacheBool,
	"items": cacheMediaList,
}

var cacheCategorySchema = cacheSchema{
	"id": cacheID, "categoryId": cacheID, "parentId": cacheID,
	"title": cacheText, "label": cacheText, "name": cacheText,
	"children": cacheCategoryList,
}

var cachePlaylistSchema = cacheSchema{
	"id": cacheID, "playlistId": cacheID, "sourceId": cacheID,
	"label": cacheText, "title": cacheText, "name": cacheText,
	"kind": cacheText, "type": cacheText, "episodes": cacheEpisodeList,
}

var cacheEpisodeSchema = cacheSchema{
	"id": cacheID, "episodeId": cacheID, "sourceId": cacheID,
	"title": cacheText, "label": cacheText, "name": cacheText,
	"index": cacheNumber, "episodeNumber": cacheNumber, "season": cacheNumber,
	"durationSec": cacheNumber, "thumbnail": cacheCover,
}

var cacheAuthorSchema = cacheSchema{
	"id": cacheID, "name": cacheText, "description": cacheText,
}

// cacheMetadata returns a detached, explicitly whitelisted copy of a plugin
// catalog result. A false result means callers must use the live result only.
func cacheMetadata(method string, raw obj) (obj, bool) {
	if raw == nil {
		return nil, false
	}
	var schema cacheSchema
	switch method {
	case "home.getSections":
		schema = cacheSchema{"sections": cacheSectionList, "items": cacheSectionList, "next": cacheCursor, "total": cacheNumber}
	case "home.listSection":
		schema = cacheSchema{"id": cacheID, "title": cacheText, "items": cacheMediaList, "next": cacheCursor, "total": cacheNumber}
	case "search.search", "catalog.list":
		schema = cacheSchema{"items": cacheMediaList, "next": cacheCursor, "total": cacheNumber}
	case "catalog.getCategories":
		schema = cacheSchema{"items": cacheCategoryList, "next": cacheCursor, "total": cacheNumber}
	case "media.getDetail":
		schema = cacheMediaSchema
	default:
		return nil, false
	}
	out, ok := cacheCopyObject(raw, schema)
	if !ok || !cacheRequiredShape(method, out) {
		return nil, false
	}
	return out, true
}

func cacheRequiredShape(method string, result obj) bool {
	switch method {
	case "home.getSections":
		_, sections := result["sections"]
		_, items := result["items"]
		return sections || items
	case "home.listSection", "search.search", "catalog.list", "catalog.getCategories":
		_, ok := result["items"]
		return ok
	case "media.getDetail":
		title, ok := result["title"].(string)
		return ok && strings.TrimSpace(title) != ""
	default:
		return false
	}
}

func cacheCopyObject(raw obj, schema cacheSchema) (obj, bool) {
	out := make(obj)
	for key, value := range raw {
		// Never drop policy flags when copying nested catalog results.
		if key == "locked" || key == "mature" {
			if value == true {
				return nil, false
			}
			continue
		}
		kind, known := schema[key]
		if cacheSensitiveKey(key) && !(known && kind == cacheCover && cacheCoverField(key)) {
			return nil, false
		}
		if !known {
			if cacheHasStructure(value) {
				return nil, false
			}
			continue
		}
		copied, ok := cacheCopyValue(kind, value)
		if !ok {
			return nil, false
		}
		out[key] = copied
	}
	return out, true
}

func cacheCoverField(key string) bool {
	switch key {
	case "cover", "image", "poster", "thumbnail", "coverUrl", "imageUrl":
		return true
	default:
		return false
	}
}

func cacheCopyValue(kind cacheValueKind, value any) (any, bool) {
	if value == nil {
		if kind == cacheCursor || kind == cacheCover {
			return nil, true
		}
		return nil, false
	}
	switch kind {
	case cacheText:
		text, ok := value.(string)
		if !ok {
			return nil, false
		}
		text, ok = cacheSanitizeText(text)
		if !ok {
			return nil, false
		}
		return text, true
	case cacheID:
		if text, ok := value.(string); ok {
			if text == "" || len(text) > 512 || cacheUnsafeText(text) {
				return nil, false
			}
			return text, true
		}
		if number, ok := cacheInteger(value); ok {
			return number, true
		}
		return nil, false
	case cacheNumber:
		if number, ok := cacheFiniteNumber(value); ok {
			return number, true
		}
		return nil, false
	case cacheBool:
		boolean, ok := value.(bool)
		return boolean, ok
	case cacheCover:
		return cacheCopyCover(value)
	case cacheTextList:
		values, ok := cacheArray(value)
		if !ok {
			return nil, false
		}
		out := make([]any, 0, len(values))
		for _, element := range values {
			text, ok := element.(string)
			if !ok {
				return nil, false
			}
			text, ok = cacheSanitizeText(text)
			if !ok {
				return nil, false
			}
			out = append(out, text)
		}
		return out, true
	case cacheMediaList:
		return cacheCopyObjectList(value, cacheMediaSchema)
	case cacheSectionList:
		return cacheCopyObjectList(value, cacheSectionSchema)
	case cacheCategoryList:
		return cacheCopyObjectList(value, cacheCategorySchema)
	case cachePlaylistList:
		return cacheCopyObjectList(value, cachePlaylistSchema)
	case cacheEpisodeList:
		return cacheCopyObjectList(value, cacheEpisodeSchema)
	case cacheAuthor:
		author, ok := cacheObject(value)
		if !ok {
			return nil, false
		}
		return cacheCopyObject(author, cacheAuthorSchema)
	case cacheCursor:
		// Opaque pagination cursors can contain short-lived credentials or
		// source state. Avoid caching a page whose cursor cannot be inspected.
		return nil, false
	default:
		return nil, false
	}
}

func cacheCopyObjectList(value any, schema cacheSchema) ([]obj, bool) {
	values, ok := cacheArray(value)
	if !ok {
		return nil, false
	}
	out := make([]obj, 0, len(values))
	for _, element := range values {
		item, ok := cacheObject(element)
		if !ok {
			return nil, false
		}
		copied, ok := cacheCopyObject(item, schema)
		if !ok {
			return nil, false
		}
		out = append(out, copied)
	}
	return out, true
}

func cacheCopyCover(value any) (any, bool) {
	if value == nil {
		return nil, true
	}
	if rawURL, ok := value.(string); ok {
		cover := metadataCoverURL(rawURL)
		if cover == "" {
			return nil, false
		}
		return cover, true
	}
	resource, ok := cacheObject(value)
	if !ok {
		return nil, false
	}
	for key := range resource {
		if (key != "url" && cacheSensitiveKey(key)) || (key != "url" && key != "alt" && key != "width" && key != "height") {
			return nil, false
		}
	}
	rawURL, ok := resource["url"].(string)
	if !ok {
		return nil, false
	}
	cover := metadataCoverURL(rawURL)
	if cover == "" {
		return nil, false
	}
	out := obj{"url": cover}
	if alt, exists := resource["alt"]; exists {
		copied, ok := cacheCopyValue(cacheText, alt)
		if !ok {
			return nil, false
		}
		out["alt"] = copied
	}
	for _, key := range []string{"width", "height"} {
		if dimension, exists := resource[key]; exists {
			copied, ok := cacheCopyValue(cacheNumber, dimension)
			if !ok {
				return nil, false
			}
			out[key] = copied
		}
	}
	return out, true
}

func cacheArray(value any) ([]any, bool) {
	switch values := value.(type) {
	case []any:
		return values, true
	case []obj:
		out := make([]any, len(values))
		for i := range values {
			out[i] = values[i]
		}
		return out, true
	default:
		return nil, false
	}
}

func cacheObject(value any) (obj, bool) {
	item, ok := value.(map[string]any)
	return item, ok && item != nil
}

func cacheHasStructure(value any) bool {
	kind := reflect.ValueOf(value)
	if !kind.IsValid() {
		return false
	}
	switch kind.Kind() {
	case reflect.Map, reflect.Slice, reflect.Array, reflect.Struct:
		return true
	default:
		return false
	}
}

func cacheSensitiveKey(key string) bool {
	var normalized strings.Builder
	for _, char := range key {
		if char >= 'A' && char <= 'Z' {
			normalized.WriteByte(byte(char + ('a' - 'A')))
		} else if (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') {
			normalized.WriteRune(char)
		}
	}
	key = normalized.String()
	for _, fragment := range []string{
		"url", "uri", "stream", "playback", "cookie", "header", "authorization",
		"token", "signature", "sign", "secret", "password", "passwd", "apikey",
		"credential", "referer", "origin", "redirect", "endpoint", "request",
	} {
		if strings.Contains(key, fragment) {
			return true
		}
	}
	return key == "src" || strings.HasSuffix(key, "src") || key == "sig"
}

func cacheUnsafeText(value string) bool {
	trimmed := strings.TrimSpace(value)
	lower := strings.ToLower(trimmed)
	if strings.Contains(lower, "://") || strings.HasPrefix(lower, "www.") || strings.Contains(lower, "bearer ") {
		return true
	}
	for _, marker := range []string{"token=", "signature=", "sign=", "sig=", "cookie=", "authorization=", "auth=", "session=", "apikey=", "api_key=", "access_key=", "auth_key=", "key=", "ticket=", "password=", "secret="} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func cacheSanitizeText(value string) (string, bool) {
	value = metadataLinkPattern.ReplaceAllString(value, "")
	if cacheUnsafeText(value) {
		return "", false
	}
	return strings.Join(strings.Fields(value), " "), true
}

func cacheInteger(value any) (any, bool) {
	switch number := value.(type) {
	case int:
		return number, true
	case int8:
		return number, true
	case int16:
		return number, true
	case int32:
		return number, true
	case int64:
		return number, true
	case uint:
		return number, true
	case uint8:
		return number, true
	case uint16:
		return number, true
	case uint32:
		return number, true
	case uint64:
		return number, true
	case float64:
		if number == math.Trunc(number) && !math.IsInf(number, 0) && !math.IsNaN(number) {
			return number, true
		}
	case float32:
		if number == float32(math.Trunc(float64(number))) && !math.IsInf(float64(number), 0) && !math.IsNaN(float64(number)) {
			return number, true
		}
	}
	return nil, false
}

func cacheFiniteNumber(value any) (any, bool) {
	switch number := value.(type) {
	case int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64:
		return number, true
	case float64:
		return number, !math.IsInf(number, 0) && !math.IsNaN(number)
	case float32:
		return number, !math.IsInf(float64(number), 0) && !math.IsNaN(float64(number))
	default:
		return nil, false
	}
}

// cacheLifetime defines how long catalog metadata can remain useful. Playback
// resolution results and other unknown methods receive the short default.
func cacheLifetime(method string, raw obj) time.Duration {
	switch method {
	case "catalog.getCategories":
		return 24 * time.Hour
	case "home.getSections", "home.listSection":
		return 3 * time.Hour
	case "search.search":
		return 6 * time.Hour
	case "media.getDetail":
		if cacheDetailFinished(raw) {
			return 72 * time.Hour
		}
		return 30 * time.Minute
	default:
		return 30 * time.Minute
	}
}

func cacheDetailFinished(raw obj) bool {
	if raw == nil {
		return false
	}
	for _, key := range []string{"finished", "completed", "isFinished", "isCompleted", "isEnd"} {
		if value, ok := raw[key].(bool); ok && value {
			return true
		}
	}
	for _, key := range []string{"status", "state", "update", "remarks"} {
		value, ok := raw[key].(string)
		if !ok {
			continue
		}
		status := strings.ToLower(strings.TrimSpace(value))
		switch status {
		case "finished", "complete", "completed", "ended", "完结", "已完结", "全剧终":
			return true
		}
	}
	return false
}
