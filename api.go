package main

import (
	"embed"
	"encoding/json"
	"io/fs"
	"net/http"
	"regexp"
	"strings"
)

// The web app (Windows, Linux, ChromeOS, any browser) is built into the binary and served at "/".
//
//go:embed web
var webFiles embed.FS

func isWebAsset(p string) bool {
	switch p {
	case "/", "/index.html", "/app.js", "/app.css", "/ics.js", "/astro.js", "/manifest.webmanifest", "/sw.js", "/icon-192.png", "/icon-512.png":
		return true
	}
	return false
}

func webHandler() http.Handler {
	sub, _ := fs.Sub(webFiles, "web")
	files := http.FileServer(http.FS(sub))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/sw.js" {
			w.Header().Set("Cache-Control", "no-cache") // so app updates reach installed copies
		}
		if r.URL.Path == "/" {
			w.Header().Set("Cache-Control", "no-cache")
		}
		files.ServeHTTP(w, r)
	})
}

// ---------- JSON API used by the web app ----------
// Events themselves are read here as raw iCalendar and written through the normal CalDAV URLs (PUT/DELETE),
// so the web app, the iPhone app and any other CalDAV client always see exactly the same data.

type apiCalendar struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Color       string   `json:"color"`
	Change      int64    `json:"change"`
	Components  []string `json:"components"`
	Description string   `json:"description,omitempty"`
	Href        string   `json:"href"`
}

type apiObject struct {
	Name string `json:"name"`
	ETag string `json:"etag"`
	ICS  string `json:"ics"`
	Href string `json:"href"`
}

var calIDPattern = regexp.MustCompile(`[^a-z0-9-]+`)

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func (s *Server) handleAPI(w http.ResponseWriter, r *http.Request, user string) {
	path := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api"), "/")
	parts := strings.Split(path, "/")
	switch {
	case path == "me" && r.Method == http.MethodGet:
		writeJSON(w, 200, map[string]any{"user": user, "version": version})

	case path == "calendars" && r.Method == http.MethodGet:
		cals, err := s.store.ListCalendars(user)
		if err != nil {
			httpError(w, err)
			return
		}
		out := make([]apiCalendar, 0, len(cals))
		for _, c := range cals {
			out = append(out, apiCalendar{ID: c.ID, Name: c.Props.Name, Color: c.Props.Color, Change: c.Props.Change,
				Components: c.Props.Components, Description: c.Props.Description, Href: hrefFor(user, c.ID)})
		}
		writeJSON(w, 200, out)

	case path == "calendars" && r.Method == http.MethodPost:
		var body struct{ Name, Color string }
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body) != nil || strings.TrimSpace(body.Name) == "" {
			http.Error(w, "name required", http.StatusBadRequest)
			return
		}
		id := strings.Trim(calIDPattern.ReplaceAllString(strings.ToLower(body.Name), "-"), "-")
		if id == "" {
			id = "calendar"
		}
		base := id
		for i := 2; ; i++ {
			if _, err := s.store.GetCalendar(user, id); err != nil {
				break
			}
			id = base + "-" + itoa(i)
		}
		if err := s.store.CreateCalendar(user, id, CalendarProps{Name: strings.TrimSpace(body.Name), Color: body.Color}); err != nil {
			httpError(w, err)
			return
		}
		writeJSON(w, 201, map[string]string{"id": id, "href": hrefFor(user, id)})

	case len(parts) == 2 && parts[0] == "calendars" && r.Method == http.MethodPatch:
		var body struct{ Name, Color *string }
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body) != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		err := s.store.UpdateCalendar(user, parts[1], func(c *CalendarProps) {
			if body.Name != nil && strings.TrimSpace(*body.Name) != "" {
				c.Name = strings.TrimSpace(*body.Name)
			}
			if body.Color != nil {
				c.Color = *body.Color
			}
		})
		if err != nil {
			httpError(w, err)
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})

	case len(parts) == 3 && parts[0] == "calendars" && parts[2] == "objects" && r.Method == http.MethodGet:
		objs, err := s.store.ListObjects(user, parts[1])
		if err != nil {
			httpError(w, err)
			return
		}
		out := make([]apiObject, 0, len(objs))
		for _, o := range objs {
			out = append(out, apiObject{Name: o.Name, ETag: o.ETag, ICS: string(o.Data), Href: objHref(user, parts[1], o.Name)})
		}
		writeJSON(w, 200, out)

	default:
		http.NotFound(w, r)
	}
}

func itoa(i int) string {
	if i == 0 {
		return "0"
	}
	var b []byte
	for i > 0 {
		b = append([]byte{byte('0' + i%10)}, b...)
		i /= 10
	}
	return string(b)
}
