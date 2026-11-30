package main

import (
	"bytes"
	"strings"
	"time"
)

// timeRange is a coarse calendar-query filter. It errs on the side of including an object:
// recurring events and anything it can't parse are always returned (clients filter precisely).
type timeRange struct{ start, end time.Time }

func parseICalTime(v string) (time.Time, bool) {
	v = strings.TrimSpace(v)
	for _, layout := range []string{"20060102T150405Z", "20060102T150405", "20060102"} {
		if t, err := time.Parse(layout, v); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

func parseTimeRange(start, end string) *timeRange {
	tr := &timeRange{start: time.Unix(0, 0), end: time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC)}
	if t, ok := parseICalTime(start); ok {
		tr.start = t
	}
	if t, ok := parseICalTime(end); ok {
		tr.end = t
	}
	return tr
}

func unfold(data []byte) []string {
	s := strings.ReplaceAll(string(data), "\r\n", "\n")
	s = strings.ReplaceAll(s, "\n ", "")
	s = strings.ReplaceAll(s, "\n\t", "")
	return strings.Split(s, "\n")
}

func propValue(line, name string) (string, bool) {
	if !strings.HasPrefix(strings.ToUpper(line), name) {
		return "", false
	}
	rest := line[len(name):]
	if rest == "" || (rest[0] != ':' && rest[0] != ';') {
		return "", false
	}
	i := strings.LastIndex(rest, ":")
	if i < 0 {
		return "", false
	}
	return rest[i+1:], true
}

func (tr *timeRange) mayOverlap(data []byte) bool {
	if bytes.Contains(data, []byte("RRULE")) || bytes.Contains(data, []byte("RDATE")) {
		return true
	}
	var start, end time.Time
	var haveStart, haveEnd bool
	for _, l := range unfold(data) {
		if v, ok := propValue(l, "DTSTART"); ok && !haveStart {
			start, haveStart = parseICalTime(v)
		} else if v, ok := propValue(l, "DTEND"); ok && !haveEnd {
			end, haveEnd = parseICalTime(v)
		} else if v, ok := propValue(l, "DUE"); ok && !haveEnd {
			end, haveEnd = parseICalTime(v)
		}
	}
	if !haveStart {
		return true
	}
	if !haveEnd || end.Before(start) {
		end = start.Add(24 * time.Hour)
	}
	slack := 14 * time.Hour // local times have no zone here; allow for any UTC offset
	return start.Add(-slack).Before(tr.end) && end.Add(slack).After(tr.start)
}

// mergeCalendars turns many event files into one .ics for export/subscription.
func mergeCalendars(objs []Object, name string) string {
	var b strings.Builder
	b.WriteString("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//C8 Server//C8 Calendar Server//EN\r\nX-WR-CALNAME:" + name + "\r\n")
	seenTZ := map[string]bool{}
	for _, o := range objs {
		lines := unfold(o.Data)
		depth := 0
		var comp []string
		var tzid string
		for _, l := range lines {
			l = strings.TrimRight(l, "\r")
			up := strings.ToUpper(l)
			if strings.HasPrefix(up, "BEGIN:") && up != "BEGIN:VCALENDAR" {
				depth++
			}
			if depth > 0 {
				comp = append(comp, l)
				if v, ok := propValue(l, "TZID"); ok && depth == 1 {
					tzid = v
				}
			}
			if strings.HasPrefix(up, "END:") && up != "END:VCALENDAR" {
				depth--
				if depth == 0 {
					isTZ := strings.EqualFold(comp[0], "BEGIN:VTIMEZONE")
					if !isTZ || !seenTZ[tzid] {
						b.WriteString(strings.Join(comp, "\r\n") + "\r\n")
					}
					if isTZ {
						seenTZ[tzid] = true
					}
					comp, tzid = nil, ""
				}
			}
		}
	}
	b.WriteString("END:VCALENDAR\r\n")
	return b.String()
}
