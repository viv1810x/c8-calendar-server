package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Store keeps calendars as plain folders of .ics files, so backups are just a copy of the data directory:
//
//	<data>/calendars/<user>/<calendar>/calendar.json   (name, color, change counter)
//	<data>/calendars/<user>/<calendar>/<event>.ics
type Store struct {
	root string
	mu   sync.RWMutex
}

type CalendarProps struct {
	Name        string    `json:"name"`
	Color       string    `json:"color"`
	Description string    `json:"description,omitempty"`
	Components  []string  `json:"components"`
	Change      int64     `json:"change"`
	Created     time.Time `json:"created"`
}

type Calendar struct {
	ID    string
	Props CalendarProps
}

type Object struct {
	Name     string
	Data     []byte
	ETag     string
	Modified time.Time
}

var (
	ErrNotFound   = errors.New("not found")
	ErrExists     = errors.New("already exists")
	ErrBadName    = errors.New("invalid name")
	ErrPrecondion = errors.New("precondition failed")
)

func NewStore(dataDir string) (*Store, error) {
	root := filepath.Join(dataDir, "calendars")
	return &Store{root: root}, os.MkdirAll(root, 0o750)
}

// safe rejects anything that could escape the user's folder.
func safe(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, "/\\\x00") && len(name) <= 255 && name != "calendar.json"
}

func (s *Store) calDir(user, cal string) string { return filepath.Join(s.root, user, cal) }

func etagOf(b []byte) string {
	h := sha256.Sum256(b)
	return `"` + hex.EncodeToString(h[:12]) + `"`
}

func writeAtomic(path string, b []byte) error {
	tmp := fmt.Sprintf("%s.tmp-%d", path, time.Now().UnixNano())
	if err := os.WriteFile(tmp, b, 0o640); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func (s *Store) readProps(user, cal string) (CalendarProps, error) {
	var p CalendarProps
	b, err := os.ReadFile(filepath.Join(s.calDir(user, cal), "calendar.json"))
	if errors.Is(err, os.ErrNotExist) {
		return p, ErrNotFound
	}
	if err != nil {
		return p, err
	}
	err = json.Unmarshal(b, &p)
	if len(p.Components) == 0 {
		p.Components = []string{"VEVENT", "VTODO"}
	}
	return p, err
}

func (s *Store) writeProps(user, cal string, p CalendarProps) error {
	b, _ := json.MarshalIndent(p, "", "  ")
	return writeAtomic(filepath.Join(s.calDir(user, cal), "calendar.json"), b)
}

func (s *Store) bump(user, cal string) error {
	p, err := s.readProps(user, cal)
	if err != nil {
		return err
	}
	p.Change++
	return s.writeProps(user, cal, p)
}

// EnsureUser creates the user's folder and a first calendar.
func (s *Store) EnsureUser(user string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	dir := filepath.Join(s.root, user)
	if _, err := os.Stat(dir); err == nil {
		return nil
	}
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	return s.createLocked(user, "personal", CalendarProps{Name: "Personal", Color: "#2F6FED"})
}

func (s *Store) ListCalendars(user string) ([]Calendar, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	entries, err := os.ReadDir(filepath.Join(s.root, user))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var out []Calendar
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		if p, err := s.readProps(user, e.Name()); err == nil {
			out = append(out, Calendar{ID: e.Name(), Props: p})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Props.Created.Before(out[j].Props.Created) })
	return out, nil
}

func (s *Store) GetCalendar(user, cal string) (Calendar, error) {
	if !safe(cal) {
		return Calendar{}, ErrNotFound
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	p, err := s.readProps(user, cal)
	return Calendar{ID: cal, Props: p}, err
}

func (s *Store) CreateCalendar(user, cal string, p CalendarProps) error {
	if !safe(cal) {
		return ErrBadName
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.createLocked(user, cal, p)
}

func (s *Store) createLocked(user, cal string, p CalendarProps) error {
	dir := s.calDir(user, cal)
	if _, err := os.Stat(dir); err == nil {
		return ErrExists
	}
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	if p.Name == "" {
		p.Name = cal
	}
	if p.Color == "" {
		p.Color = "#2F6FED"
	}
	if len(p.Components) == 0 {
		p.Components = []string{"VEVENT", "VTODO"}
	}
	p.Created = time.Now()
	p.Change = 1
	return s.writeProps(user, cal, p)
}

func (s *Store) UpdateCalendar(user, cal string, fn func(*CalendarProps)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, err := s.readProps(user, cal)
	if err != nil {
		return err
	}
	fn(&p)
	p.Change++
	return s.writeProps(user, cal, p)
}

func (s *Store) DeleteCalendar(user, cal string) error {
	if !safe(cal) {
		return ErrNotFound
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.readProps(user, cal); err != nil {
		return err
	}
	// Keep a recoverable copy instead of destroying data outright.
	trash := filepath.Join(s.root, "..", "trash", user)
	os.MkdirAll(trash, 0o750)
	return os.Rename(s.calDir(user, cal), filepath.Join(trash, cal+"-"+strconv.FormatInt(time.Now().Unix(), 10)))
}

func (s *Store) ListObjects(user, cal string) ([]Object, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if _, err := s.readProps(user, cal); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(s.calDir(user, cal))
	if err != nil {
		return nil, err
	}
	var out []Object
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".ics") {
			continue
		}
		if o, err := s.readObject(user, cal, e.Name()); err == nil {
			out = append(out, o)
		}
	}
	return out, nil
}

func (s *Store) readObject(user, cal, name string) (Object, error) {
	path := filepath.Join(s.calDir(user, cal), name)
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return Object{}, ErrNotFound
	}
	if err != nil {
		return Object{}, err
	}
	st, _ := os.Stat(path)
	o := Object{Name: name, Data: b, ETag: etagOf(b)}
	if st != nil {
		o.Modified = st.ModTime()
	}
	return o, nil
}

func (s *Store) GetObject(user, cal, name string) (Object, error) {
	if !safe(cal) || !safe(name) {
		return Object{}, ErrNotFound
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.readObject(user, cal, name)
}

// PutObject stores an event. ifMatch / ifNoneMatch follow HTTP precondition rules.
func (s *Store) PutObject(user, cal, name string, data []byte, ifMatch string, ifNoneMatch bool) (etag string, created bool, err error) {
	if !safe(cal) || !safe(name) {
		return "", false, ErrBadName
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.readProps(user, cal); err != nil {
		return "", false, err
	}
	old, err := s.readObject(user, cal, name)
	exists := err == nil
	if ifNoneMatch && exists {
		return "", false, ErrPrecondion
	}
	if ifMatch != "" && ifMatch != "*" && (!exists || old.ETag != ifMatch) {
		return "", false, ErrPrecondion
	}
	if ifMatch == "*" && !exists {
		return "", false, ErrPrecondion
	}
	if err := writeAtomic(filepath.Join(s.calDir(user, cal), name), data); err != nil {
		return "", false, err
	}
	return etagOf(data), !exists, s.bump(user, cal)
}

func (s *Store) DeleteObject(user, cal, name, ifMatch string) error {
	if !safe(cal) || !safe(name) {
		return ErrNotFound
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	old, err := s.readObject(user, cal, name)
	if err != nil {
		return err
	}
	if ifMatch != "" && ifMatch != "*" && old.ETag != ifMatch {
		return ErrPrecondion
	}
	if err := os.Remove(filepath.Join(s.calDir(user, cal), name)); err != nil {
		return err
	}
	return s.bump(user, cal)
}
