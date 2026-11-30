// C8 Calendar Server — a small, self-hosted CalDAV server for the C8 Calendar app
// (and any other CalDAV client: Apple Calendar, Thunderbird, DAVx⁵, GNOME Calendar…).
package main

import (
	"bufio"
	"context"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

var version = "1.0.0"

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func usage() {
	fmt.Fprintf(os.Stderr, `C8 Calendar Server %s

Usage:
  c8-calendar-server [serve] [flags]     run the server (default)
  c8-calendar-server adduser <name>      create a user (asks for a password)
  c8-calendar-server passwd <name>       change a user's password
  c8-calendar-server deluser <name>      remove a user (calendars are kept on disk)
  c8-calendar-server users               list users
  c8-calendar-server version

Flags (or environment variables):
  -data   C8CAL_DATA    data directory            (default ./data)
  -listen C8CAL_LISTEN  address to listen on      (default :5232)
  -cert   C8CAL_CERT    TLS certificate file      (optional)
  -key    C8CAL_KEY     TLS key file              (optional)

First start: set C8CAL_USER and C8CAL_PASSWORD to create the first account,
or one named "admin" is created and its password printed once.
`, version)
}

func main() {
	args := os.Args[1:]
	cmd := "serve"
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		cmd, args = args[0], args[1:]
	}
	fs := flag.NewFlagSet(cmd, flag.ExitOnError)
	fs.Usage = usage
	data := fs.String("data", env("C8CAL_DATA", defaultDataDir()), "data directory")
	listen := fs.String("listen", env("C8CAL_LISTEN", ":5232"), "listen address")
	cert := fs.String("cert", env("C8CAL_CERT", ""), "TLS certificate")
	key := fs.String("key", env("C8CAL_KEY", ""), "TLS key")
	password := fs.String("password", "", "password for adduser/passwd (otherwise asked interactively)")
	// Allow flags both before and after the user name.
	var positional []string
	for len(args) > 0 {
		fs.Parse(args)
		args = fs.Args()
		if len(args) > 0 {
			positional = append(positional, args[0])
			args = args[1:]
		}
	}

	if err := os.MkdirAll(*data, 0o750); err != nil {
		log.Fatal(err)
	}
	users, err := LoadUsers(*data)
	if err != nil {
		log.Fatalf("reading users: %v", err)
	}

	switch cmd {
	case "serve":
		serve(*data, *listen, *cert, *key, users)
	case "adduser", "passwd":
		if len(positional) != 1 {
			usage()
			os.Exit(2)
		}
		name := positional[0]
		exists := false
		for _, n := range users.Names() {
			exists = exists || n == name
		}
		if cmd == "adduser" && exists {
			log.Fatalf("user %q already exists (use passwd to change the password)", name)
		}
		if cmd == "passwd" && !exists {
			log.Fatalf("no user %q", name)
		}
		pw := *password
		if pw == "" {
			pw = ask("Password for " + name + ": ")
		}
		if err := users.Set(name, pw); err != nil {
			log.Fatal(err)
		}
		if cmd == "adduser" {
			store, _ := NewStore(*data)
			store.EnsureUser(name)
		}
		fmt.Printf("✓ %s saved\n", name)
	case "deluser":
		if len(positional) != 1 {
			usage()
			os.Exit(2)
		}
		if err := users.Delete(positional[0]); err != nil {
			log.Fatal(err)
		}
		fmt.Printf("✓ removed %s (their calendars are still in %s)\n", positional[0], filepath.Join(*data, "calendars", positional[0]))
	case "users":
		for _, n := range users.Names() {
			fmt.Println(n)
		}
	case "version":
		fmt.Println(version)
	default:
		usage()
		os.Exit(2)
	}
}

func ask(prompt string) string {
	fmt.Print(prompt)
	line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
	return strings.TrimSpace(line)
}

func serve(data, listen, cert, key string, users *Users) {
	store, err := NewStore(data)
	if err != nil {
		log.Fatal(err)
	}
	if users.Count() == 0 {
		name, pw := env("C8CAL_USER", "admin"), os.Getenv("C8CAL_PASSWORD")
		generated := pw == ""
		if generated {
			pw = randomPassword()
		}
		if err := users.Set(name, pw); err != nil {
			log.Fatalf("creating first user: %v", err)
		}
		store.EnsureUser(name)
		if generated {
			log.Printf("════════════════════════════════════════════")
			log.Printf("  First account created")
			log.Printf("  user:     %s", name)
			log.Printf("  password: %s", pw)
			log.Printf("  (shown once — change it with: c8-calendar-server passwd %s)", name)
			log.Printf("════════════════════════════════════════════")
		} else {
			log.Printf("first account %q created from C8CAL_USER/C8CAL_PASSWORD", name)
		}
	}

	srv := &http.Server{
		Addr:              listen,
		Handler:           NewServer(store, users),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	go func() {
		stop := make(chan os.Signal, 1)
		signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
		<-stop
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		srv.Shutdown(ctx)
	}()

	log.Printf("C8 Calendar Server %s listening on %s (data: %s, %d users)", version, listen, data, users.Count())
	if _, port, err := net.SplitHostPort(listen); err == nil {
		if addrs := lanAddresses(port); len(addrs) > 0 {
			log.Printf("In the C8 Calendar app choose Add Account → C8 Calendar Server. It should find this server")
			log.Printf("automatically; otherwise enter one of: %s", strings.Join(addrs, "  "))
		}
	}
	stopAnnounce := announce(listen)
	defer stopAnnounce()
	if cert != "" && key != "" {
		err = srv.ListenAndServeTLS(cert, key)
	} else {
		if !strings.HasPrefix(listen, "127.0.0.1") && !strings.HasPrefix(listen, "localhost") {
			log.Printf("note: plain HTTP. Put it behind HTTPS (Tailscale serve, Caddy, nginx) or pass -cert/-key before exposing it to the internet.")
		}
		err = srv.ListenAndServe()
	}
	if err != nil && err != http.ErrServerClosed {
		stopAnnounce()
		if strings.Contains(err.Error(), "address already in use") {
			log.Fatalf("port %s is already in use. Is the server already running? Use -listen :OTHERPORT to pick another.", listen)
		}
		log.Fatal(err)
	}
}
