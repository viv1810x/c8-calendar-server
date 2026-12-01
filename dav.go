package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/xml"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	nsDAV = "DAV:"
	nsCal = "urn:ietf:params:xml:ns:caldav"
	nsCS  = "http://calendarserver.org/ns/"
	nsIC  = "http://apple.com/ns/ical/"
)

var prefixes = map[string]string{nsDAV: "d", nsCal: "c", nsCS: "cs", nsIC: "ic"}

// ---------- tiny XML tree for request bodies ----------

type node struct {
	Space, Local string
	Attr         map[string]string
	Children     []*node
	Text         string
}

func parseXML(r io.Reader) (*node, error) {
	d := xml.NewDecoder(io.LimitReader(r, 4<<20))
	var stack []*node
	var root *node
	for {
		tok, err := d.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		switch t := tok.(type) {
		case xml.StartElement:
			n := &node{Space: t.Name.Space, Local: t.Name.Local, Attr: map[string]string{}}
			for _, a := range t.Attr {
				n.Attr[a.Name.Local] = a.Value
			}
			if len(stack) > 0 {
				p := stack[len(stack)-1]
				p.Children = append(p.Children, n)
			} else {
				root = n
			}
			stack = append(stack, n)
		case xml.EndElement:
			stack = stack[:len(stack)-1]
		case xml.CharData:
			if len(stack) > 0 {
				stack[len(stack)-1].Text += string(t)
			}
		}
	}
	return root, nil
}

func (n *node) child(local string) *node {
	if n == nil {
		return nil
	}
	for _, c := range n.Children {
		if c.Local == local {
			return c
		}
	}
	return nil
}

func (n *node) find(local string) *node {
	if n == nil {
		return nil
	}
	if n.Local == local {
		return n
	}
	for _, c := range n.Children {
		if f := c.find(local); f != nil {
			return f
		}
	}
	return nil
}

type propName struct{ Space, Local string }

// ---------- server ----------

type Server struct {
	store *Store
	users *Users

	failMu sync.Mutex
	fails  map[string][]time.Time            // per IP: one entry per distinct wrong login
	seen   map[string]map[[32]byte]time.Time // per IP: wrong logins already counted
}

func NewServer(store *Store, users *Users) *Server {
	return &Server{store: store, users: users, fails: map[string][]time.Time{}, seen: map[string]map[[32]byte]time.Time{}}
}

type resource struct {
	kind   string // root | home | calendar | object
	user   string
	cal    Calendar
	object Object
	href   string
}

// hrefFor builds a collection URL (/dav/<user>/<cal>/); objHref builds an event URL.
func hrefFor(parts ...string) string {
	var b strings.Builder
	b.WriteString("/dav/")
	for _, p := range parts {
		b.WriteString(url.PathEscape(p) + "/")
	}
	return b.String()
}

func objHref(user, cal, name string) string { return hrefFor(user, cal) + url.PathEscape(name) }

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	rec := &statusRecorder{ResponseWriter: w, code: 200}
	start := time.Now()
	defer func() {
		log.Printf("%s %s %d %s", r.Method, r.URL.Path, rec.code, time.Since(start).Round(time.Millisecond))
	}()
	w = rec
	w.Header().Set("Server", "C8 Calendar Server")

	switch {
	case r.URL.Path == "/.well-known/caldav" || r.URL.Path == "/.well-known/caldav/":
		http.Redirect(w, r, "/dav/", http.StatusMovedPermanently)
		return
	case r.URL.Path == "/healthz":
		w.Write([]byte("ok\n"))
		return
	case r.URL.Path == "/status" && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		s.statusPage(w, r)
		return
	case (r.Method == http.MethodGet || r.Method == http.MethodHead) && isWebAsset(r.URL.Path):
		webHandler().ServeHTTP(w, r)
		return
	case strings.HasPrefix(r.URL.Path, "/api/"):
		user, ok := s.authenticate(w, r)
		if !ok {
			return
		}
		s.handleAPI(w, r, user)
		return
	case r.Method == http.MethodOptions:
		s.options(w)
		return
	}

	path := r.URL.Path
	if path == "/" { // some clients PROPFIND the server root
		path = "/dav/"
	}
	if !strings.HasPrefix(path, "/dav/") && path != "/dav" {
		http.NotFound(w, r)
		return
	}

	user, ok := s.authenticate(w, r)
	if !ok {
		return
	}

	segs := strings.Split(strings.Trim(strings.TrimPrefix(path, "/dav"), "/"), "/")
	if len(segs) == 1 && segs[0] == "" {
		segs = nil
	}
	if len(segs) > 0 && segs[0] != user {
		http.Error(w, "You can only access your own calendars.", http.StatusForbidden)
		return
	}
	var calID, objName string
	if len(segs) > 1 {
		calID = segs[1]
	}
	if len(segs) > 2 {
		objName = segs[2]
	}
	if len(segs) > 3 {
		http.NotFound(w, r)
		return
	}

	switch {
	case objName != "":
		s.handleObject(w, r, user, calID, objName)
	case calID != "":
		s.handleCalendar(w, r, user, calID)
	case len(segs) == 1:
		s.handleHome(w, r, user)
	default:
		s.handleRoot(w, r, user)
	}
}

type statusRecorder struct {
	http.ResponseWriter
	code int
}

func (s *statusRecorder) WriteHeader(c int) { s.code = c; s.ResponseWriter.WriteHeader(c) }

func (s *Server) options(w http.ResponseWriter) {
	w.Header().Set("DAV", "1, 3, calendar-access, extended-mkcol")
	w.Header().Set("Allow", "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT, MKCALENDAR, MKCOL")
	w.WriteHeader(http.StatusOK)
}

// ---------- auth with simple brute-force protection ----------

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func (s *Server) authenticate(w http.ResponseWriter, r *http.Request) (string, bool) {
	ip := clientIP(r)
	s.failMu.Lock()
	recent := s.fails[ip][:0]
	for _, t := range s.fails[ip] {
		if time.Since(t) < 10*time.Minute {
			recent = append(recent, t)
		}
	}
	s.fails[ip] = recent
	blocked := len(recent) >= 20
	s.failMu.Unlock()
	if blocked {
		w.Header().Set("Retry-After", "600")
		http.Error(w, "Too many failed logins from this device. Try again in 10 minutes.", http.StatusTooManyRequests)
		return "", false
	}
	user, pass, ok := r.BasicAuth()
	if ok && s.users.Check(user, pass) {
		s.store.EnsureUser(user)
		return user, true
	}
	if ok {
		// Count *different* wrong logins: a device that keeps retrying the same old password (background sync,
		// several requests per sign-in) counts once, while someone guessing passwords is still stopped.
		key := sha256.Sum256([]byte(user + "\x00" + pass))
		s.failMu.Lock()
		if s.seen[ip] == nil {
			s.seen[ip] = map[[32]byte]time.Time{}
		}
		last, repeat := s.seen[ip][key]
		if !repeat || time.Since(last) >= 10*time.Minute {
			s.fails[ip] = append(s.fails[ip], time.Now())
		}
		s.seen[ip][key] = time.Now()
		for k, t := range s.seen[ip] {
			if time.Since(t) >= 10*time.Minute {
				delete(s.seen[ip], k)
			}
		}
		n := len(s.fails[ip])
		s.failMu.Unlock()
		// Say which account failed (never the password), so "why can't I sign in" is easy to answer.
		known := "unknown user"
		for _, name := range s.users.Names() {
			if name == user {
				known = "wrong password"
			}
		}
		log.Printf("sign-in failed for %q from %s (%s, %d/20 in 10 min)", user, ip, known, n)
	}
	// The web app shows its own sign-in screen, so don't trigger the browser's password pop-up for it.
	if r.Header.Get("X-C8-Client") != "web" {
		w.Header().Set("WWW-Authenticate", `Basic realm="C8 Calendar", charset="UTF-8"`)
	}
	http.Error(w, "Sign in with your C8 Calendar Server account.", http.StatusUnauthorized)
	return "", false
}

// ---------- handlers ----------

func (s *Server) handleRoot(w http.ResponseWriter, r *http.Request, user string) {
	switch r.Method {
	case "PROPFIND":
		s.propfind(w, r, []resource{{kind: "root", user: user, href: "/dav/"}}, nil)
	default:
		methodNotAllowed(w)
	}
}

func (s *Server) handleHome(w http.ResponseWriter, r *http.Request, user string) {
	home := resource{kind: "home", user: user, href: hrefFor(user)}
	switch r.Method {
	case "PROPFIND":
		s.propfind(w, r, []resource{home}, func() []resource {
			cals, _ := s.store.ListCalendars(user)
			out := make([]resource, 0, len(cals))
			for _, c := range cals {
				out = append(out, resource{kind: "calendar", user: user, cal: c, href: hrefFor(user, c.ID)})
			}
			return out
		})
	case "REPORT":
		// principal-property-search etc. — answer with an empty result.
		writeMultistatus(w, "")
	default:
		methodNotAllowed(w)
	}
}

func (s *Server) handleCalendar(w http.ResponseWriter, r *http.Request, user, calID string) {
	switch r.Method {
	case "MKCALENDAR", "MKCOL":
		s.mkcalendar(w, r, user, calID)
		return
	}
	cal, err := s.store.GetCalendar(user, calID)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	res := resource{kind: "calendar", user: user, cal: cal, href: hrefFor(user, calID)}
	switch r.Method {
	case "PROPFIND":
		s.propfind(w, r, []resource{res}, func() []resource {
			objs, _ := s.store.ListObjects(user, calID)
			out := make([]resource, 0, len(objs))
			for _, o := range objs {
				out = append(out, resource{kind: "object", user: user, cal: cal, object: o, href: objHref(user, calID, o.Name)})
			}
			return out
		})
	case "PROPPATCH":
		s.proppatch(w, r, res)
	case "REPORT":
		s.report(w, r, res)
	case "DELETE":
		if err := s.store.DeleteCalendar(user, calID); err != nil {
			httpError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	case "GET", "HEAD":
		// Export the whole calendar as one .ics file.
		objs, _ := s.store.ListObjects(user, calID)
		w.Header().Set("Content-Type", "text/calendar; charset=utf-8")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.ics"`, calID))
		if r.Method == "HEAD" {
			return
		}
		w.Write([]byte(mergeCalendars(objs, cal.Props.Name)))
	default:
		methodNotAllowed(w)
	}
}

func (s *Server) handleObject(w http.ResponseWriter, r *http.Request, user, calID, name string) {
	switch r.Method {
	case "GET", "HEAD":
		o, err := s.store.GetObject(user, calID, name)
		if err != nil {
			httpError(w, err)
			return
		}
		w.Header().Set("ETag", o.ETag)
		w.Header().Set("Content-Type", "text/calendar; charset=utf-8")
		w.Header().Set("Last-Modified", o.Modified.UTC().Format(http.TimeFormat))
		if r.Method == "GET" {
			w.Write(o.Data)
		}
	case "PUT":
		body, err := io.ReadAll(io.LimitReader(r.Body, 10<<20))
		if err != nil || !bytes.Contains(body, []byte("BEGIN:VCALENDAR")) {
			http.Error(w, "Body must be an iCalendar (text/calendar) object.", http.StatusUnsupportedMediaType)
			return
		}
		etag, created, err := s.store.PutObject(user, calID, name, body, r.Header.Get("If-Match"), r.Header.Get("If-None-Match") == "*")
		if err != nil {
			httpError(w, err)
			return
		}
		w.Header().Set("ETag", etag)
		if created {
			w.WriteHeader(http.StatusCreated)
		} else {
			w.WriteHeader(http.StatusNoContent)
		}
	case "DELETE":
		if err := s.store.DeleteObject(user, calID, name, r.Header.Get("If-Match")); err != nil {
			httpError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	case "PROPFIND":
		cal, err := s.store.GetCalendar(user, calID)
		if err != nil {
			httpError(w, err)
			return
		}
		o, err := s.store.GetObject(user, calID, name)
		if err != nil {
			httpError(w, err)
			return
		}
		s.propfind(w, r, []resource{{kind: "object", user: user, cal: cal, object: o, href: objHref(user, calID, name)}}, nil)
	default:
		methodNotAllowed(w)
	}
}

func methodNotAllowed(w http.ResponseWriter) {
	http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
}

func httpError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrNotFound):
		http.Error(w, "Not found", http.StatusNotFound)
	case errors.Is(err, ErrPrecondion):
		http.Error(w, "Precondition failed", http.StatusPreconditionFailed)
	case errors.Is(err, ErrExists):
		http.Error(w, "Already exists", http.StatusMethodNotAllowed)
	case errors.Is(err, ErrBadName):
		http.Error(w, "Invalid name", http.StatusBadRequest)
	default:
		log.Printf("error: %v", err)
		http.Error(w, "Server error", http.StatusInternalServerError)
	}
}

// ---------- PROPFIND / PROPPATCH ----------

func requestedProps(body *node) (names []propName, all bool) {
	if body == nil || body.child("allprop") != nil || body.child("propname") != nil {
		return nil, true
	}
	prop := body.child("prop")
	if prop == nil {
		return nil, true
	}
	for _, c := range prop.Children {
		names = append(names, propName{c.Space, c.Local})
	}
	return names, false
}

var allProps = map[string][]propName{
	"root":     {{nsDAV, "resourcetype"}, {nsDAV, "current-user-principal"}, {nsDAV, "displayname"}},
	"home":     {{nsDAV, "resourcetype"}, {nsDAV, "displayname"}, {nsDAV, "current-user-principal"}, {nsCal, "calendar-home-set"}, {nsDAV, "principal-URL"}},
	"calendar": {{nsDAV, "resourcetype"}, {nsDAV, "displayname"}, {nsIC, "calendar-color"}, {nsCS, "getctag"}, {nsCal, "supported-calendar-component-set"}, {nsDAV, "current-user-privilege-set"}, {nsDAV, "owner"}},
	"object":   {{nsDAV, "resourcetype"}, {nsDAV, "getetag"}, {nsDAV, "getcontenttype"}, {nsDAV, "getcontentlength"}, {nsDAV, "getlastmodified"}},
}

func (s *Server) propfind(w http.ResponseWriter, r *http.Request, self []resource, children func() []resource) {
	body, err := parseXML(r.Body)
	if err != nil {
		http.Error(w, "Bad XML", http.StatusBadRequest)
		return
	}
	names, all := requestedProps(body)
	list := self
	if children != nil && r.Header.Get("Depth") != "0" {
		list = append(list, children()...)
	}
	var b strings.Builder
	for _, res := range list {
		want := names
		if all {
			want = allProps[res.kind]
		}
		b.WriteString(s.responseXML(res, want))
	}
	writeMultistatus(w, b.String())
}

func (s *Server) responseXML(res resource, props []propName) string {
	var ok, missing strings.Builder
	for _, p := range props {
		if v, found := s.propValue(res, p); found {
			ok.WriteString(v)
		} else {
			missing.WriteString(emptyElem(p))
		}
	}
	return responseBlock(res.href, ok.String(), missing.String())
}

func responseBlock(href, ok, missing string) string {
	var b strings.Builder
	b.WriteString("<d:response><d:href>" + html.EscapeString(href) + "</d:href>")
	if ok != "" {
		b.WriteString("<d:propstat><d:prop>" + ok + "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>")
	}
	if missing != "" {
		b.WriteString("<d:propstat><d:prop>" + missing + "</d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>")
	}
	b.WriteString("</d:response>")
	return b.String()
}

func elem(p propName, inner string) string {
	if pre, ok := prefixes[p.Space]; ok {
		return "<" + pre + ":" + p.Local + ">" + inner + "</" + pre + ":" + p.Local + ">"
	}
	return `<x:` + p.Local + ` xmlns:x="` + html.EscapeString(p.Space) + `">` + inner + `</x:` + p.Local + `>`
}

func emptyElem(p propName) string {
	if pre, ok := prefixes[p.Space]; ok {
		return "<" + pre + ":" + p.Local + "/>"
	}
	return `<x:` + p.Local + ` xmlns:x="` + html.EscapeString(p.Space) + `"/>`
}

func (s *Server) propValue(res resource, p propName) (string, bool) {
	principal := hrefFor(res.user)
	switch p {
	case propName{nsDAV, "current-user-principal"}:
		return elem(p, "<d:href>"+principal+"</d:href>"), true
	case propName{nsDAV, "principal-URL"}, propName{nsDAV, "owner"}:
		if res.kind == "root" {
			return "", false
		}
		return elem(p, "<d:href>"+principal+"</d:href>"), true
	case propName{nsCal, "calendar-home-set"}:
		return elem(p, "<d:href>"+principal+"</d:href>"), res.kind == "home" || res.kind == "root"
	case propName{nsDAV, "principal-collection-set"}:
		return elem(p, "<d:href>/dav/</d:href>"), true
	case propName{nsDAV, "supported-report-set"}:
		if res.kind != "calendar" {
			return "", false
		}
		return elem(p, "<d:supported-report><d:report><c:calendar-query/></d:report></d:supported-report>"+
			"<d:supported-report><d:report><c:calendar-multiget/></d:report></d:supported-report>"), true
	case propName{nsDAV, "current-user-privilege-set"}:
		return elem(p, "<d:privilege><d:all/></d:privilege><d:privilege><d:read/></d:privilege><d:privilege><d:write/></d:privilege>"+
			"<d:privilege><d:write-properties/></d:privilege><d:privilege><d:write-content/></d:privilege>"+
			"<d:privilege><d:bind/></d:privilege><d:privilege><d:unbind/></d:privilege>"), res.kind != "root"
	case propName{nsDAV, "resourcetype"}:
		switch res.kind {
		case "home":
			return elem(p, "<d:collection/><d:principal/>"), true
		case "calendar":
			return elem(p, "<d:collection/><c:calendar/>"), true
		case "root":
			return elem(p, "<d:collection/>"), true
		default:
			return emptyElem(p), true
		}
	case propName{nsDAV, "displayname"}:
		switch res.kind {
		case "calendar":
			return elem(p, html.EscapeString(res.cal.Props.Name)), true
		case "home":
			return elem(p, html.EscapeString(res.user)), true
		case "root":
			return elem(p, "C8 Calendar Server"), true
		}
	}

	if res.kind == "calendar" {
		c := res.cal.Props
		switch p {
		case propName{nsIC, "calendar-color"}:
			return elem(p, html.EscapeString(c.Color)), true
		case propName{nsIC, "calendar-order"}:
			return elem(p, "1"), true
		case propName{nsCS, "getctag"}:
			return elem(p, strconv.FormatInt(c.Change, 10)), true
		case propName{nsCal, "calendar-description"}:
			return elem(p, html.EscapeString(c.Description)), c.Description != ""
		case propName{nsCal, "supported-calendar-component-set"}:
			var b strings.Builder
			for _, comp := range c.Components {
				b.WriteString(`<c:comp name="` + html.EscapeString(comp) + `"/>`)
			}
			return elem(p, b.String()), true
		case propName{nsCal, "supported-calendar-data"}:
			return elem(p, `<c:calendar-data content-type="text/calendar" version="2.0"/>`), true
		case propName{nsDAV, "getcontenttype"}:
			return elem(p, "text/calendar; charset=utf-8"), true
		}
	}
	if res.kind == "object" {
		o := res.object
		switch p {
		case propName{nsDAV, "getetag"}:
			return elem(p, html.EscapeString(o.ETag)), true
		case propName{nsDAV, "getcontenttype"}:
			return elem(p, "text/calendar; charset=utf-8; component=vevent"), true
		case propName{nsDAV, "getcontentlength"}:
			return elem(p, strconv.Itoa(len(o.Data))), true
		case propName{nsDAV, "getlastmodified"}:
			return elem(p, o.Modified.UTC().Format(http.TimeFormat)), true
		case propName{nsCal, "calendar-data"}:
			return elem(p, html.EscapeString(string(o.Data))), true
		}
	}
	return "", false
}

func (s *Server) proppatch(w http.ResponseWriter, r *http.Request, res resource) {
	body, err := parseXML(r.Body)
	if err != nil || body == nil {
		http.Error(w, "Bad XML", http.StatusBadRequest)
		return
	}
	var ok, denied strings.Builder
	changes := map[propName]string{}
	for _, op := range body.Children { // <set> / <remove>
		prop := op.child("prop")
		if prop == nil {
			continue
		}
		for _, p := range prop.Children {
			pn := propName{p.Space, p.Local}
			switch pn {
			case propName{nsDAV, "displayname"}, propName{nsIC, "calendar-color"}, propName{nsCal, "calendar-description"}, propName{nsIC, "calendar-order"}:
				val := strings.TrimSpace(p.Text)
				if op.Local == "remove" {
					val = ""
				}
				changes[pn] = val
				ok.WriteString(emptyElem(pn))
			default:
				denied.WriteString(emptyElem(pn))
			}
		}
	}
	if len(changes) > 0 {
		s.store.UpdateCalendar(res.user, res.cal.ID, func(c *CalendarProps) {
			for k, v := range changes {
				switch k.Local {
				case "displayname":
					if v != "" {
						c.Name = v
					}
				case "calendar-color":
					c.Color = v
				case "calendar-description":
					c.Description = v
				}
			}
		})
	}
	var b strings.Builder
	b.WriteString("<d:response><d:href>" + html.EscapeString(res.href) + "</d:href>")
	if ok.Len() > 0 {
		b.WriteString("<d:propstat><d:prop>" + ok.String() + "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>")
	}
	if denied.Len() > 0 {
		b.WriteString("<d:propstat><d:prop>" + denied.String() + "</d:prop><d:status>HTTP/1.1 403 Forbidden</d:status></d:propstat>")
	}
	b.WriteString("</d:response>")
	writeMultistatus(w, b.String())
}

func (s *Server) mkcalendar(w http.ResponseWriter, r *http.Request, user, calID string) {
	props := CalendarProps{}
	if body, err := parseXML(r.Body); err == nil && body != nil {
		if r.Method == "MKCOL" {
			if rt := body.find("resourcetype"); rt == nil || rt.child("calendar") == nil {
				http.Error(w, "Only calendar collections can be created here.", http.StatusForbidden)
				return
			}
		}
		if n := body.find("displayname"); n != nil {
			props.Name = strings.TrimSpace(n.Text)
		}
		if n := body.find("calendar-color"); n != nil {
			props.Color = strings.TrimSpace(n.Text)
		}
		if n := body.find("calendar-description"); n != nil {
			props.Description = strings.TrimSpace(n.Text)
		}
		if set := body.find("supported-calendar-component-set"); set != nil {
			for _, c := range set.Children {
				if name := c.Attr["name"]; name != "" {
					props.Components = append(props.Components, strings.ToUpper(name))
				}
			}
		}
	} else if r.Method == "MKCOL" {
		http.Error(w, "Only calendar collections can be created here.", http.StatusForbidden)
		return
	}
	if err := s.store.CreateCalendar(user, calID, props); err != nil {
		httpError(w, err)
		return
	}
	w.WriteHeader(http.StatusCreated)
}

// ---------- REPORT ----------

func (s *Server) report(w http.ResponseWriter, r *http.Request, res resource) {
	body, err := parseXML(r.Body)
	if err != nil || body == nil {
		http.Error(w, "Bad XML", http.StatusBadRequest)
		return
	}
	names, all := requestedProps(body)
	if all {
		names = append(allProps["object"], propName{nsCal, "calendar-data"})
	}
	var b strings.Builder
	switch body.Local {
	case "calendar-multiget":
		for _, h := range body.Children {
			if h.Local != "href" {
				continue
			}
			path := strings.TrimSpace(h.Text)
			if u, err := url.Parse(path); err == nil {
				path = u.Path // decoded
			}
			i := strings.LastIndex(path, "/")
			parent, name := path[:i+1], path[i+1:]
			o, err := s.store.GetObject(res.user, res.cal.ID, name)
			if err != nil || parent != "/dav/"+res.user+"/"+res.cal.ID+"/" {
				b.WriteString("<d:response><d:href>" + html.EscapeString(strings.TrimSpace(h.Text)) + "</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>")
				continue
			}
			b.WriteString(s.responseXML(resource{kind: "object", user: res.user, cal: res.cal, object: o, href: objHref(res.user, res.cal.ID, o.Name)}, names))
		}
	case "calendar-query":
		comp := ""
		if f := body.child("filter"); f != nil {
			if vc := f.find("comp-filter"); vc != nil {
				if inner := vc.child("comp-filter"); inner != nil {
					comp = strings.ToUpper(inner.Attr["name"])
				}
			}
		}
		var tr *timeRange
		if t := body.find("time-range"); t != nil {
			tr = parseTimeRange(t.Attr["start"], t.Attr["end"])
		}
		objs, _ := s.store.ListObjects(res.user, res.cal.ID)
		for _, o := range objs {
			if comp != "" && !bytes.Contains(o.Data, []byte("BEGIN:"+comp)) {
				continue
			}
			if tr != nil && !tr.mayOverlap(o.Data) {
				continue
			}
			b.WriteString(s.responseXML(resource{kind: "object", user: res.user, cal: res.cal, object: o, href: objHref(res.user, res.cal.ID, o.Name)}, names))
		}
	default:
		http.Error(w, "Report not supported", http.StatusNotImplemented)
		return
	}
	writeMultistatus(w, b.String())
}

func writeMultistatus(w http.ResponseWriter, inner string) {
	w.Header().Set("Content-Type", "application/xml; charset=utf-8")
	w.WriteHeader(http.StatusMultiStatus)
	io.WriteString(w, `<?xml version="1.0" encoding="utf-8"?>`+"\n"+
		`<d:multistatus xmlns:d="DAV:" xmlns:c="`+nsCal+`" xmlns:cs="`+nsCS+`" xmlns:ic="`+nsIC+`">`+inner+`</d:multistatus>`)
}

// ---------- status page ----------

func (s *Server) statusPage(w http.ResponseWriter, r *http.Request) {
	scheme := "http"
	if r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https" {
		scheme = "https"
	}
	addr := scheme + "://" + r.Host
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	fmt.Fprintf(w, `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>C8 Calendar Server</title><style>
body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 20px;color:#1c1c1e;background:#f5f6fa}
.card{background:#fff;border-radius:16px;padding:24px;box-shadow:0 2px 12px #0001}h1{font-size:24px;margin:0 0 4px}
code{background:#eef0f5;padding:2px 6px;border-radius:6px}.ok{color:#30a46c;font-weight:600}
@media(prefers-color-scheme:dark){body{background:#000;color:#f2f2f7}.card{background:#1c1c1e}code{background:#2c2c2e}}
</style></head><body><div class="card"><h1>📅 C8 Calendar Server</h1><p class="ok">● Running</p>
<p>In the C8 Calendar app: <b>Settings → Add Account → C8 Calendar Server</b>, then enter:</p>
<p>Server: <code>%s</code><br>Username and password: your account on this server.</p>
<p>Other apps (Apple Calendar, Thunderbird, DAVx⁵) work too: add a CalDAV account with the same address.</p>
<p style="color:#8e8e93;font-size:14px">%d user(s) · version %s</p></div></body></html>`, html.EscapeString(addr), s.users.Count(), version)
}
