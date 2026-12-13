package main

import (
	"context"
	"strings"
	"testing"
)

func TestCommandBoundary(t *testing.T) {
	var out strings.Builder
	m := New(Config{Root: t.TempDir(), StateDir: t.TempDir()})
	if m.command(context.Background(), "unknown", strings.NewReader("{}"), &out) == nil {
		t.Fatal("accepted unknown command")
	}
	if err := m.command(context.Background(), "key", strings.NewReader(`{"key":"invalid-sentinel"}`), &out); err != nil || !strings.Contains(out.String(), `"error"`) || strings.Contains(out.String(), "invalid-sentinel") {
		t.Fatal("expected safe key rejection")
	}
	out.Reset()
	if err := m.command(context.Background(), "snapshot", strings.NewReader(""), &out); err != nil || !strings.Contains(out.String(), `"status"`) || !strings.Contains(out.String(), `"snapshot"`) {
		t.Fatal("missing snapshot or overview")
	}
}
