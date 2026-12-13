package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"
)

const (
	keyVariable = "RIOT_API_KEY"
	// devKeyLifetime is how long a Riot development key lasts after it is issued.
	devKeyLifetime = 24 * time.Hour
	keyCheckURL    = "https://na1.api.riotgames.com/lol/status/v4/platform-data"
)

var keyPattern = regexp.MustCompile(`^RGAPI-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// KeyInfo describes the saved key without revealing it.
type KeyInfo struct {
	Fingerprint string     `json:"fingerprint"`
	SavedAt     *time.Time `json:"savedAt,omitempty"`
	ExpiresAt   *time.Time `json:"expiresAt,omitempty"`
}

type keyRecord struct {
	Fingerprint string    `json:"fingerprint"`
	SavedAt     time.Time `json:"savedAt"`
}

func fingerprint(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])[:12]
}

func readKey(envFile string) (string, os.FileInfo) {
	info, err := os.Stat(envFile)
	if err != nil {
		return "", nil
	}
	data, err := os.ReadFile(envFile)
	if err != nil {
		return "", info
	}
	for _, line := range strings.Split(string(data), "\n") {
		if value, ok := strings.CutPrefix(line, keyVariable+"="); ok {
			return strings.Trim(strings.TrimSpace(value), `"'`), info
		}
	}
	return "", info
}

// keyInfo reports the fingerprint of the key in .env and when it was saved: from
// the hub's key record when it matches, else from the .env modification time.
func (m *Module) keyInfo() KeyInfo {
	key, info := readKey(m.envFile)
	if key == "" {
		return KeyInfo{}
	}
	out := KeyInfo{Fingerprint: fingerprint(key)}
	saved := info.ModTime().UTC()
	var record keyRecord
	if data, err := os.ReadFile(m.keyRecord); err == nil && json.Unmarshal(data, &record) == nil && record.Fingerprint == out.Fingerprint {
		saved = record.SavedAt
	}
	expires := saved.Add(devKeyLifetime)
	out.SavedAt, out.ExpiresAt = &saved, &expires
	return out
}

type keyRequest struct {
	Key string `json:"key"`
}

// rotateKey checks a new key with Riot once, writes it to .env, and restarts the collectors.
func (m *Module) rotateKey(ctx context.Context, in keyRequest) (any, error) {
	key := strings.TrimSpace(in.Key)
	if !keyPattern.MatchString(key) {
		return nil, Reject(http.StatusBadRequest, "That does not look like a Riot key (RGAPI-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).")
	}
	current, _ := readKey(m.envFile)
	if current == key {
		return map[string]any{"message": "This key is already saved.", "fingerprint": fingerprint(key)}, nil
	}
	if err := m.checkKey(ctx, key); err != nil {
		return nil, err
	}
	if err := writeKey(m.envFile, key); err != nil {
		return nil, err
	}
	record, _ := json.Marshal(keyRecord{Fingerprint: fingerprint(key), SavedAt: time.Now().UTC()})
	if err := writeAtomic(m.keyRecord, record, 0o600); err != nil {
		return nil, err
	}
	m.cache.Invalidate()
	if _, err := m.run(ctx, "systemctl", "--user", "restart", "--no-block", "rift-delta-collect.target"); err != nil {
		return nil, Reject(http.StatusConflict, "Saved key %s. Restart rift-delta-collect.target by hand.", fingerprint(key))
	}
	return map[string]any{"message": "Saved key " + fingerprint(key) + " and queued a collector restart. Collectors report the new key within about a minute.",
		"fingerprint": fingerprint(key)}, nil
}

func (m *Module) checkKey(ctx context.Context, key string) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, m.keyCheckURL, nil)
	if err != nil {
		return err
	}
	request.Header.Set("X-Riot-Token", key)
	// Riot blocks some default client user agents.
	request.Header.Set("User-Agent", "fleet-hub/1")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return Reject(http.StatusBadGateway, "Could not reach Riot. Key unchanged. Try again later.")
	}
	response.Body.Close()
	switch {
	case response.StatusCode == http.StatusOK:
		return nil
	case response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden:
		return Reject(http.StatusBadRequest, "Riot rejected the key (HTTP %d). Key unchanged.", response.StatusCode)
	}
	return Reject(http.StatusBadGateway, "Riot returned HTTP %d. Key unchanged. Try again later.", response.StatusCode)
}

// writeKey replaces the key line in .env, keeps every other line, and keeps the file private.
func writeKey(envFile, key string) error {
	data, err := os.ReadFile(envFile)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	lines := []string{keyVariable + "=" + key}
	if text := strings.TrimRight(string(data), "\n"); text != "" {
		for _, line := range strings.Split(text, "\n") {
			if !strings.HasPrefix(line, keyVariable+"=") {
				lines = append(lines, line)
			}
		}
	}
	return writeAtomic(envFile, []byte(strings.Join(lines, "\n")+"\n"), 0o600)
}
