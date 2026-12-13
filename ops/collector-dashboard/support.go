package main

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// Cached holds one value that a module loads at most once per TTL. Concurrent
// readers share a single load, and a reader whose context ends stops waiting. A
// failed load keeps serving the previous value until the next TTL.
type Cached[T any] struct {
	TTL time.Duration

	mu      sync.Mutex
	value   T
	err     error
	loaded  time.Time
	loading chan struct{}
	// generation counts invalidations, so a load that started before one does
	// not mark its result fresh.
	generation uint64
}

// Get returns the cached value, loading it first when it is older than TTL.
func (c *Cached[T]) Get(ctx context.Context, load func(context.Context) (T, error)) (T, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.loaded.IsZero() && time.Since(c.loaded) < c.TTL {
		return c.value, c.err
	}
	// A load that an Invalidate overtook leaves loaded zero, so wait for the next one.
	for {
		if c.loading == nil {
			done := make(chan struct{})
			c.loading = done
			// The load outlives any one reader, so it runs on its own context.
			go c.fill(done, c.generation, load)
		}
		done := c.loading
		c.mu.Unlock()
		select {
		case <-done:
		case <-ctx.Done():
			c.mu.Lock()
			var zero T
			return zero, ctx.Err()
		}
		c.mu.Lock()
		if !c.loaded.IsZero() {
			return c.value, c.err
		}
	}
}

func (c *Cached[T]) fill(done chan struct{}, generation uint64, load func(context.Context) (T, error)) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	value, err := load(ctx)
	c.mu.Lock()
	defer c.mu.Unlock()
	if err == nil || c.loaded.IsZero() || c.err != nil {
		c.value, c.err = value, err
	}
	if generation == c.generation {
		c.loaded = time.Now()
	}
	c.loading = nil
	close(done)
}

// Invalidate makes the next Get load again, including when a load is running.
func (c *Cached[T]) Invalidate() {
	c.mu.Lock()
	c.loaded = time.Time{}
	c.generation++
	c.mu.Unlock()
}

// Runner runs a command and returns its standard output. Tests replace it.
type Runner func(ctx context.Context, name string, args ...string) (string, error)

const maxCommandOutput = 4 << 20

// Run runs name with args, bounded by timeout and a 4 MiB output limit.
func Run(ctx context.Context, name string, args ...string) (string, error) {
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
	}
	cmd := exec.CommandContext(ctx, name, args...)
	var stdout limitedBuffer
	var stderr bytes.Buffer
	stdout.limit = maxCommandOutput
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		detail := strings.TrimSpace(stderr.String())
		if len(detail) > 300 {
			detail = detail[:300]
		}
		return stdout.String(), fmt.Errorf("%s: %w %s", name, err, detail)
	}
	return stdout.String(), nil
}

type limitedBuffer struct {
	bytes.Buffer
	limit int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if room := b.limit - b.Len(); room < len(p) {
		if room > 0 {
			b.Buffer.Write(p[:room])
		}
		return len(p), nil
	}
	return b.Buffer.Write(p)
}
