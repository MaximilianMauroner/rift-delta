package main

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

//go:embed all:web/dist
var assets embed.FS

type Problem struct {
	Status  int
	Message string
}

func (p *Problem) Error() string { return p.Message }
func Reject(status int, format string, args ...any) error {
	return &Problem{status, fmt.Sprintf(format, args...)}
}

func main() {
	home, err := os.UserHomeDir()
	if err != nil {
		log.Fatal(err)
	}
	root := os.Getenv("RIFT_DELTA_ROOT")
	if root == "" {
		root = filepath.Join(home, "work/rift-delta")
	}
	state := os.Getenv("FLEET_HUB_STATE")
	if state == "" {
		state = filepath.Join(home, ".local/state/fleet-hub")
	}
	hooks := filepath.Join(state, "hooks")
	if err := os.MkdirAll(hooks, 0700); err != nil {
		log.Fatal(err)
	}
	if len(os.Args) > 1 && os.Args[1] == "index" {
		cache := os.Getenv("FLEET_HUB_CACHE")
		if cache == "" {
			cache = filepath.Join(home, ".cache/fleet-hub/rift-delta")
		}
		if _, err := BuildIndex(root, cache, IndexPath(state)); err != nil {
			log.Fatal(err)
		}
		return
	}
	login, parent := os.Getenv("FLEET_HUB_LOGIN"), os.Getenv("FLEET_HUB_ORIGIN")
	if login == "" || parent == "" {
		log.Fatal("Set FLEET_HUB_LOGIN and FLEET_HUB_ORIGIN")
	}
	app := New(Config{Root: root, StateDir: state})
	origin := parent + ":8798"
	go app.publish(filepath.Join(hooks, "rift-delta.json"), origin)
	server := http.Server{Addr: "127.0.0.1:8798", Handler: app.handler(login, parent, origin), ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(server.ListenAndServe())
}

type report struct {
	Manifest
	FullPage bool `json:"fullPage"`
	Status
	PageURL   string    `json:"pageUrl"`
	ExpiresAt time.Time `json:"expiresAt"`
}

func (m *Module) publish(path, origin string) {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		snapshot := report{Manifest: m.Manifest(), FullPage: true, Status: m.Status(context.Background()), PageURL: origin + "/", ExpiresAt: time.Now().UTC().Add(2 * time.Minute)}
		data, err := json.Marshal(snapshot)
		if err == nil {
			err = writeAtomic(path, data, 0600)
		}
		if err != nil {
			log.Printf("publish dashboard: %v", err)
		}
		<-ticker.C
	}
}

func (m *Module) handler(login, parent, origin string) http.Handler {
	mux := http.NewServeMux()
	dist, _ := fs.Sub(assets, "web/dist")
	mux.Handle("GET /", http.FileServerFS(dist))
	mux.HandleFunc("GET /api/snapshot", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("fresh") == "1" {
			m.cache.Invalidate()
		}
		value, err := m.cache.Get(r.Context(), m.collect)
		respond(w, value, err)
	})
	mux.HandleFunc("POST /api/key", func(w http.ResponseWriter, r *http.Request) {
		media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if r.Header.Get("Origin") != origin || media != "application/json" {
			respond(w, nil, Reject(403, "Use the dashboard key form."))
			return
		}
		var in keyRequest
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&in) != nil {
			respond(w, nil, Reject(400, "Invalid key request."))
			return
		}
		value, err := m.rotateKey(r.Context(), in)
		respond(w, value, err)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			respond(w, map[string]bool{"ok": true}, nil)
			return
		}
		if values := r.Header.Values("Tailscale-User-Login"); len(values) != 1 || values[0] != login {
			http.Error(w, "Owner login required.", 403)
			return
		}
		w.Header().Set("Content-Security-Policy", "frame-ancestors "+parent)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-store")
		mux.ServeHTTP(w, r)
	})
}

func respond(w http.ResponseWriter, value any, err error) {
	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		var p *Problem
		if !errors.As(err, &p) {
			p = &Problem{500, "The collector dashboard could not complete this request."}
		}
		w.WriteHeader(p.Status)
		value = map[string]string{"error": p.Message}
	}
	json.NewEncoder(w).Encode(value)
}
