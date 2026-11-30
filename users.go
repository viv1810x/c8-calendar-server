package main

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"sync"
	"time"
)

// Users are kept in <data>/users.json with salted PBKDF2-SHA256 hashes.
type userRecord struct {
	Salt    string    `json:"salt"`
	Hash    string    `json:"hash"`
	Iter    int       `json:"iter"`
	Created time.Time `json:"created"`
}

type Users struct {
	path  string
	mu    sync.Mutex
	users map[string]userRecord
	// Successful logins are cached briefly so every request doesn't pay for PBKDF2.
	cache map[[32]byte]time.Time
}

var validName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,63}$`)

const pbkdfIter = 210_000

func LoadUsers(dataDir string) (*Users, error) {
	u := &Users{path: filepath.Join(dataDir, "users.json"), users: map[string]userRecord{}, cache: map[[32]byte]time.Time{}}
	b, err := os.ReadFile(u.path)
	if errors.Is(err, os.ErrNotExist) {
		return u, nil
	}
	if err != nil {
		return nil, err
	}
	return u, json.Unmarshal(b, &u.users)
}

func (u *Users) save() error {
	b, _ := json.MarshalIndent(u.users, "", "  ")
	tmp := u.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, u.path)
}

func hashPassword(pw string, salt []byte, iter int) []byte {
	k, _ := pbkdf2.Key(sha256.New, pw, salt, iter, 32)
	return k
}

func (u *Users) Set(name, password string) error {
	if !validName.MatchString(name) {
		return fmt.Errorf("user names may use letters, digits and . _ @ - (max 64)")
	}
	if len(password) < 8 {
		return fmt.Errorf("password must be at least 8 characters")
	}
	salt := make([]byte, 16)
	rand.Read(salt)
	u.mu.Lock()
	defer u.mu.Unlock()
	rec := userRecord{Salt: base64.StdEncoding.EncodeToString(salt), Hash: base64.StdEncoding.EncodeToString(hashPassword(password, salt, pbkdfIter)), Iter: pbkdfIter, Created: time.Now()}
	if old, ok := u.users[name]; ok {
		rec.Created = old.Created
	}
	u.users[name] = rec
	u.cache = map[[32]byte]time.Time{}
	return u.save()
}

func (u *Users) Delete(name string) error {
	u.mu.Lock()
	defer u.mu.Unlock()
	if _, ok := u.users[name]; !ok {
		return fmt.Errorf("no user %q", name)
	}
	delete(u.users, name)
	u.cache = map[[32]byte]time.Time{}
	return u.save()
}

func (u *Users) Names() []string {
	u.mu.Lock()
	defer u.mu.Unlock()
	out := make([]string, 0, len(u.users))
	for n := range u.users {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

func (u *Users) Count() int { u.mu.Lock(); defer u.mu.Unlock(); return len(u.users) }

func (u *Users) Check(name, password string) bool {
	key := sha256.Sum256([]byte(name + "\x00" + password))
	u.mu.Lock()
	if t, ok := u.cache[key]; ok && time.Since(t) < 10*time.Minute {
		u.mu.Unlock()
		return true
	}
	rec, ok := u.users[name]
	u.mu.Unlock()
	if !ok {
		hashPassword(password, []byte("timing-pad-salt!"), pbkdfIter) // same cost for unknown users
		return false
	}
	salt, _ := base64.StdEncoding.DecodeString(rec.Salt)
	want, _ := base64.StdEncoding.DecodeString(rec.Hash)
	if subtle.ConstantTimeCompare(hashPassword(password, salt, rec.Iter), want) != 1 {
		return false
	}
	u.mu.Lock()
	u.cache[key] = time.Now()
	u.mu.Unlock()
	return true
}

func randomPassword() string {
	b := make([]byte, 12)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}
