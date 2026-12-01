package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestWebAppAndAPI(t *testing.T) {
	ts, _ := setup(t)

	// The web app is public (it shows its own sign-in screen); the old status page moved to /status.
	if r, body := do(t, ts, "GET", "/", "", "", nil); r.StatusCode != 200 || !strings.Contains(body, "C8 Calendar") || !strings.Contains(body, "app.js") {
		t.Fatalf("web app: %d", r.StatusCode)
	}
	for _, p := range []string{"/app.js", "/ics.js", "/app.css", "/manifest.webmanifest", "/sw.js", "/icon-192.png", "/status"} {
		if r, _ := do(t, ts, "GET", p, "", "", nil); r.StatusCode != 200 {
			t.Fatalf("%s: %d", p, r.StatusCode)
		}
	}

	// API needs a login, and the web client never gets a browser password pop-up.
	r, _ := do(t, ts, "GET", "/api/me", "", "", map[string]string{"X-C8-Client": "web"})
	if r.StatusCode != 401 || r.Header.Get("WWW-Authenticate") != "" {
		t.Fatalf("api auth: %d %q", r.StatusCode, r.Header.Get("WWW-Authenticate"))
	}
	if r, body := do(t, ts, "GET", "/api/me", "alice", "", nil); r.StatusCode != 200 || !strings.Contains(body, `"alice"`) {
		t.Fatalf("me: %d %s", r.StatusCode, body)
	}

	// Create a calendar, add an event through CalDAV (as the iPhone would), read it back through the API (as the web app does).
	r, body := do(t, ts, "POST", "/api/calendars", "alice", `{"name":"Family Trips","color":"#30A46C"}`, nil)
	if r.StatusCode != 201 || !strings.Contains(body, `"family-trips"`) {
		t.Fatalf("create: %d %s", r.StatusCode, body)
	}
	if r, _ := do(t, ts, "PUT", "/dav/alice/family-trips/e1.ics", "alice", event, nil); r.StatusCode != 201 {
		t.Fatalf("put: %d", r.StatusCode)
	}
	_, body = do(t, ts, "GET", "/api/calendars", "alice", "", nil)
	var cals []apiCalendar
	json.Unmarshal([]byte(body), &cals)
	var fam *apiCalendar
	for i := range cals {
		if cals[i].ID == "family-trips" {
			fam = &cals[i]
		}
	}
	if fam == nil || fam.Color != "#30A46C" || fam.Change < 2 || fam.Href != "/dav/alice/family-trips/" {
		t.Fatalf("calendars: %s", body)
	}
	_, body = do(t, ts, "GET", "/api/calendars/family-trips/objects", "alice", "", nil)
	var objs []apiObject
	json.Unmarshal([]byte(body), &objs)
	if len(objs) != 1 || objs[0].Name != "e1.ics" || !strings.Contains(objs[0].ICS, "SUMMARY:Hello") || objs[0].ETag == "" {
		t.Fatalf("objects: %s", body)
	}
	if r, _ := do(t, ts, "PATCH", "/api/calendars/family-trips", "alice", `{"name":"Trips"}`, nil); r.StatusCode != 200 {
		t.Fatalf("patch: %d", r.StatusCode)
	}
	// Users stay separate.
	if r, _ := do(t, ts, "GET", "/api/calendars/family-trips/objects", "bob", "", nil); r.StatusCode != 404 {
		t.Fatalf("bob should not see alice's calendar: %d", r.StatusCode)
	}
}
