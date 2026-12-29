package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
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
	Expired     bool       `json:"expired,omitempty"`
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
	out.SavedAt, out.ExpiresAt, out.Expired = &saved, &expires, time.Now().After(expires)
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

// keyNotActive starts the error for a key Riot does not know yet. A newly regenerated
// key can take minutes to become valid, so the page repeats the command while it sees
// this text (web/src/key.ts). Fleet Hub passes only the error text to the page.
const keyNotActive = "Riot does not accept this key yet"

// tryLater ends the error when Riot is unreachable or failing. A waiting page repeats after it too.
const tryLater = "Key unchanged. Try again later."

// checkKey asks Riot once. Waiting here would hit Fleet Hub's 20-second command limit
// and block the dashboard's refreshes.
func (m *Module) checkKey(ctx context.Context, key string) error {
	status, reason, err := m.askRiot(ctx, key)
	if err != nil {
		return Reject(http.StatusBadGateway, "Could not reach Riot. "+tryLater)
	}
	switch {
	case status == http.StatusOK:
		return nil
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		if reason == "" {
			reason = http.StatusText(status)
		}
		// Riot answers 401 for a key it does not know yet. 403 means it knows the key and refuses it.
		problem, advice := keyNotActive, "Copy the newest key from developer.riotgames.com, or wait a minute and save it again."
		if status == http.StatusForbidden {
			problem, advice = "Riot rejected the key", "Copy the newest key from developer.riotgames.com."
		}
		return Reject(http.StatusBadRequest, "%s (HTTP %d: %s). Key unchanged. %s", problem, status, reason, advice)
	}
	if status >= http.StatusInternalServerError {
		return Reject(http.StatusBadGateway, "Riot returned HTTP %d. "+tryLater, status)
	}
	// A rate limit or an unexpected answer must not be repeated every few seconds.
	return Reject(http.StatusBadGateway, "Riot returned HTTP %d. Key unchanged. Wait a few minutes and save it again.", status)
}

// askRiot makes one status request and returns the HTTP status and Riot's reason.
func (m *Module) askRiot(ctx context.Context, key string) (int, string, error) {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, m.keyCheckURL, nil)
	if err != nil {
		return 0, "", err
	}
	request.Header.Set("X-Riot-Token", key)
	// Riot blocks some default client user agents.
	request.Header.Set("User-Agent", "fleet-hub/1")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return 0, "", err
	}
	defer response.Body.Close()
	var body struct {
		Status struct {
			Message string `json:"message"`
		} `json:"status"`
	}
	_ = json.NewDecoder(io.LimitReader(response.Body, 4<<10)).Decode(&body)
	return response.StatusCode, strings.ReplaceAll(body.Status.Message, key, "<key>"), nil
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
