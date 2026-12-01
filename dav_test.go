package main

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func setup(t *testing.T) (*httptest.Server, *Users) {
	dir := t.TempDir()
	users, _ := LoadUsers(dir)
	users.Set("alice", "alice-password")
	users.Set("bob", "bob-password")
	store, _ := NewStore(dir)
	ts := httptest.NewServer(NewServer(store, users))
	t.Cleanup(ts.Close)
	return ts, users
}

func do(t *testing.T, ts *httptest.Server, method, path, user, body string, hdr map[string]string) (*http.Response, string) {
	t.Helper()
	req, _ := http.NewRequest(method, ts.URL+path, strings.NewReader(body))
	if user != "" {
		req.SetBasicAuth(user, user+"-password")
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	c := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	return resp, string(b)
}

const event = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:e1\r\nDTSTART:20261201T100000Z\r\nDTEND:20261201T110000Z\r\nSUMMARY:Hello\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

func TestDiscoveryAndAuth(t *testing.T) {
	ts, _ := setup(t)
	if r, _ := do(t, ts, "PROPFIND", "/dav/", "", "", nil); r.StatusCode != 401 {
		t.Fatalf("want 401 without auth, got %d", r.StatusCode)
	}
	if r, _ := do(t, ts, "GET", "/.well-known/caldav", "", "", nil); r.StatusCode != 301 || r.Header.Get("Location") != "/dav/" {
		t.Fatalf("well-known redirect: %d %s", r.StatusCode, r.Header.Get("Location"))
	}
	r, body := do(t, ts, "PROPFIND", "/dav/", "alice", `<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>`, map[string]string{"Depth": "0"})
	if r.StatusCode != 207 || !strings.Contains(body, "<d:href>/dav/alice/</d:href>") {
		t.Fatalf("principal: %d %s", r.StatusCode, body)
	}
	_, body = do(t, ts, "PROPFIND", "/dav/alice/", "alice", `<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/><d:resourcetype/><d:displayname/><x:unknown xmlns:x="urn:x"/></d:prop></d:propfind>`, map[string]string{"Depth": "1"})
	if !strings.Contains(body, "/dav/alice/personal/") || !strings.Contains(body, "<c:calendar/>") || !strings.Contains(body, "404 Not Found") {
		t.Fatalf("home listing: %s", body)
	}
	// Bob can't read Alice.
	if r, _ := do(t, ts, "PROPFIND", "/dav/alice/", "bob", "", nil); r.StatusCode != 403 {
		t.Fatalf("cross-user access: %d", r.StatusCode)
	}
}

func TestEventLifecycle(t *testing.T) {
	ts, _ := setup(t)
	if r, _ := do(t, ts, "MKCALENDAR", "/dav/alice/work/", "alice", `<c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:ic="http://apple.com/ns/ical/"><d:set><d:prop><d:displayname>Work</d:displayname><ic:calendar-color>#E5484D</ic:calendar-color></d:prop></d:set></c:mkcalendar>`, nil); r.StatusCode != 201 {
		t.Fatalf("mkcalendar %d", r.StatusCode)
	}
	_, body := do(t, ts, "PROPFIND", "/dav/alice/work/", "alice", `<d:propfind xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/"><d:prop><cs:getctag/><d:displayname/></d:prop></d:propfind>`, map[string]string{"Depth": "0"})
	if !strings.Contains(body, "<cs:getctag>1</cs:getctag>") || !strings.Contains(body, ">Work<") {
		t.Fatalf("calendar props: %s", body)
	}

	r, _ := do(t, ts, "PUT", "/dav/alice/work/e1.ics", "alice", event, map[string]string{"If-None-Match": "*"})
	if r.StatusCode != 201 || r.Header.Get("ETag") == "" {
		t.Fatalf("put %d", r.StatusCode)
	}
	etag := r.Header.Get("ETag")
	if r, _ := do(t, ts, "PUT", "/dav/alice/work/e1.ics", "alice", event, map[string]string{"If-None-Match": "*"}); r.StatusCode != 412 {
		t.Fatalf("create over existing should be 412, got %d", r.StatusCode)
	}
	if r, _ := do(t, ts, "PUT", "/dav/alice/work/e1.ics", "alice", event, map[string]string{"If-Match": `"stale"`}); r.StatusCode != 412 {
		t.Fatalf("stale If-Match should be 412, got %d", r.StatusCode)
	}
	updated := strings.Replace(event, "Hello", "Hello again", 1)
	r, _ = do(t, ts, "PUT", "/dav/alice/work/e1.ics", "alice", updated, map[string]string{"If-Match": etag})
	if r.StatusCode != 204 || r.Header.Get("ETag") == etag {
		t.Fatalf("update %d", r.StatusCode)
	}

	_, body = do(t, ts, "REPORT", "/dav/alice/work/", "alice", `<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="20261101T000000Z" end="20270101T000000Z"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`, map[string]string{"Depth": "1"})
	if !strings.Contains(body, "/dav/alice/work/e1.ics") {
		t.Fatalf("query: %s", body)
	}
	_, body = do(t, ts, "REPORT", "/dav/alice/work/", "alice", `<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="20250101T000000Z" end="20250201T000000Z"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`, map[string]string{"Depth": "1"})
	if strings.Contains(body, "e1.ics") {
		t.Fatalf("time-range should exclude: %s", body)
	}
	_, body = do(t, ts, "REPORT", "/dav/alice/work/", "alice", `<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><d:href>/dav/alice/work/e1.ics</d:href><d:href>/dav/alice/work/missing.ics</d:href></c:calendar-multiget>`, nil)
	if !strings.Contains(body, "Hello again") || !strings.Contains(body, "404 Not Found") {
		t.Fatalf("multiget: %s", body)
	}
	_, body = do(t, ts, "PROPFIND", "/dav/alice/work/", "alice", `<d:propfind xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/"><d:prop><cs:getctag/></d:prop></d:propfind>`, map[string]string{"Depth": "0"})
	if !strings.Contains(body, "<cs:getctag>3</cs:getctag>") {
		t.Fatalf("ctag should have advanced: %s", body)
	}
	if r, body := do(t, ts, "GET", "/dav/alice/work/", "alice", "", nil); r.StatusCode != 200 || !strings.Contains(body, "X-WR-CALNAME:Work") {
		t.Fatalf("export: %d %s", r.StatusCode, body)
	}
	if r, _ := do(t, ts, "DELETE", "/dav/alice/work/e1.ics", "alice", "", nil); r.StatusCode != 204 {
		t.Fatalf("delete %d", r.StatusCode)
	}
	if r, _ := do(t, ts, "GET", "/dav/alice/work/e1.ics", "alice", "", nil); r.StatusCode != 404 {
		t.Fatalf("deleted object should 404, got %d", r.StatusCode)
	}
	if r, _ := do(t, ts, "DELETE", "/dav/alice/work/", "alice", "", nil); r.StatusCode != 204 {
		t.Fatalf("delete calendar %d", r.StatusCode)
	}
}

func TestPathTraversalAndBadInput(t *testing.T) {
	ts, _ := setup(t)
	for _, p := range []string{"/dav/alice/personal/..%2F..%2Fusers.json", "/dav/alice/personal/calendar.json", "/dav/alice/../bob/personal/"} {
		if r, _ := do(t, ts, "GET", p, "alice", "", nil); r.StatusCode == 200 {
			t.Fatalf("%s should not be readable", p)
		}
	}
	if r, _ := do(t, ts, "PUT", "/dav/alice/personal/x.ics", "alice", "not a calendar", nil); r.StatusCode != 415 {
		t.Fatalf("non-ical body should be rejected, got %d", r.StatusCode)
	}
}

func TestBruteForceLimit(t *testing.T) {
	ts, _ := setup(t)
	// A device stuck on an old password (same wrong login over and over) must not lock itself out…
	for i := 0; i < 40; i++ {
		req, _ := http.NewRequest("PROPFIND", ts.URL+"/dav/", nil)
		req.SetBasicAuth("alice", "old-password")
		r, _ := http.DefaultClient.Do(req)
		r.Body.Close()
	}
	if r, _ := do(t, ts, "PROPFIND", "/dav/", "alice", "", nil); r.StatusCode != 207 {
		t.Fatalf("repeating one wrong password should not block the right one, got %d", r.StatusCode)
	}
	// …but guessing 20 different passwords is stopped.
	for i := 0; i < 20; i++ {
		req, _ := http.NewRequest("PROPFIND", ts.URL+"/dav/", nil)
		req.SetBasicAuth("alice", fmt.Sprintf("guess-%d", i))
		r, _ := http.DefaultClient.Do(req)
		r.Body.Close()
	}
	if r, _ := do(t, ts, "PROPFIND", "/dav/", "alice", "", nil); r.StatusCode != 429 {
		t.Fatalf("want 429 after many failures, got %d", r.StatusCode)
	}
}
