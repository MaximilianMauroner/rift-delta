package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
)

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

	if err := os.MkdirAll(state, 0700); err != nil {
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

	if len(os.Args) != 2 {
		log.Fatal("expected index, snapshot or key")
	}
	m := New(Config{Root: root, StateDir: state})
	if err := m.command(context.Background(), os.Args[1], os.Stdin, os.Stdout); err != nil {
		log.Fatal("collector command failed")
	}
}

func (m *Module) command(ctx context.Context, op string, input io.Reader, output io.Writer) error {
	enc := json.NewEncoder(output)
	switch op {
	case "snapshot":
		value, err := m.cache.Get(ctx, m.collect)
		if err != nil {
			return err
		}
		return enc.Encode(map[string]any{"snapshot": value, "status": m.Status(ctx)})
	case "key":
		var req keyRequest
		if err := json.NewDecoder(io.LimitReader(input, 4096)).Decode(&req); err != nil {
			return enc.Encode(map[string]string{"error": "Invalid key request."})
		}
		result, err := m.rotateKey(ctx, req)
		if err != nil {
			var problem *Problem
			if errors.As(err, &problem) {
				return enc.Encode(map[string]string{"error": problem.Message})
			}
			return err
		}
		return enc.Encode(result)
	default:
		return errors.New("unknown command")
	}
}
