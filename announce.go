package main

import (
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

// Bonjour / mDNS: lets the C8 Calendar app find this server on the home network without typing an address.
// We use the system's own mDNS daemon (avahi on Linux, mDNSResponder on macOS) instead of opening port 5353 ourselves.
const serviceType = "_c8calendar._tcp"

func announce(listen string) (stop func()) {
	if os.Getenv("C8CAL_NO_BONJOUR") != "" {
		return func() {}
	}
	_, portStr, err := net.SplitHostPort(listen)
	if err != nil {
		return func() {}
	}
	port, _ := strconv.Atoi(portStr)
	if host, _, _ := net.SplitHostPort(listen); host == "127.0.0.1" || host == "localhost" {
		return func() {} // not reachable from other devices anyway
	}
	name := "C8 Calendar on " + shortHostname()
	var cmd *exec.Cmd
	switch {
	case runtime.GOOS == "darwin" && has("dns-sd"):
		cmd = exec.Command("dns-sd", "-R", name, serviceType, "local", strconv.Itoa(port), "path=/dav/")
	case has("avahi-publish-service"):
		cmd = exec.Command("avahi-publish-service", name, serviceType, strconv.Itoa(port), "path=/dav/")
	case has("avahi-publish"):
		cmd = exec.Command("avahi-publish", "-s", name, serviceType, strconv.Itoa(port), "path=/dav/")
	default:
		log.Printf("tip: install avahi-daemon (avahi-utils) so the app can find this server automatically")
		return func() {}
	}
	if err := cmd.Start(); err != nil {
		log.Printf("bonjour: %v", err)
		return func() {}
	}
	log.Printf("announcing %q on the local network", name)
	return func() { cmd.Process.Kill() }
}

func has(bin string) bool { _, err := exec.LookPath(bin); return err == nil }

func shortHostname() string {
	h, _ := os.Hostname()
	if i := strings.IndexByte(h, '.'); i > 0 {
		h = h[:i]
	}
	if h == "" {
		h = "this computer"
	}
	return h
}

// lanAddresses lists the addresses people can type into the app.
func lanAddresses(port string) []string {
	var out []string
	ifaces, _ := net.Interfaces()
	for _, ifc := range ifaces {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := ifc.Addrs()
		for _, a := range addrs {
			ipn, ok := a.(*net.IPNet)
			if !ok || ipn.IP.To4() == nil {
				continue
			}
			ip := ipn.IP.String()
			if strings.HasPrefix(ip, "172.17.") || strings.HasPrefix(ip, "169.254.") {
				continue // docker bridge / link-local
			}
			out = append(out, "http://"+ip+":"+port)
		}
	}
	return out
}

// defaultDataDir keeps double-click starts tidy: ./data if it exists, otherwise a per-user folder.
func defaultDataDir() string {
	if st, err := os.Stat("data"); err == nil && st.IsDir() {
		return "data"
	}
	if dir, err := os.UserConfigDir(); err == nil {
		return filepath.Join(dir, "C8 Calendar Server")
	}
	return "data"
}
