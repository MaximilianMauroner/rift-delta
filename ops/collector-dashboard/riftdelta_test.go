package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const stateJSON = `{"schemaVersion":"v1","platform":"EUW1","routing":"EUROPE","status":"running","lastStopReason":null,
"requestsByHost":{"europe.api.riotgames.com":500,"euw1.api.riotgames.com":10},"rateLimitedByHost":{"europe.api.riotgames.com":2},
"matchesArchived":3,"offloadedBytesTotal":1000,"localDiskBytes":50,"keyFingerprint":"KEYFP",
"strata":{"GOLD_I":{"seedsEnrolled":4,"archived":{"x":1}},"IRON_IV":{"seedsEnrolled":6}},
"seeds":[{"puuid":"a","checksAtMs":[2000,3000],"nested":{"deep":[1,2,{"x":[]}]}},{"puuid":"b","checksAtMs":[1500]},{"puuid":"c"}],
"pending":[{"matchId":"m1","attributions":[{"x":1}]},{"matchId":"m2"}],
"lobbyRanks":{"waiting":[["p",[{"matchId":"m"}]]],"stats":{"rows_ladder":10,"rows_cache":5,"rows_lookup":0}},
"errors":{}}`

func TestDecodeState(t *testing.T) {
	state, err := decodeState(strings.NewReader(stateJSON))
	if err != nil {
		t.Fatal(err)
	}
	if state.Platform != "EUW1" || state.Seeds != 3 || state.NextCheckMs != 1500 || state.Pending != 2 ||
		state.SeedsEnrolled != 10 || state.LobbyRows != 15 || state.RequestsByHost["europe.api.riotgames.com"] != 500 || state.LastStopReason != nil {
		t.Fatalf("state = %+v", state)
	}
}

func sampleLine(at time.Time, tier, regime string) string {
	return `{"kind":"archive","archivedAt":"` + at.Format(time.RFC3339Nano) + `","tier":"` + tier + `","regime":"` + regime + `"}` + "\n"
}

func writeFixture(t *testing.T, now time.Time) string {
	t.Helper()
	root := t.TempDir()
	euw := filepath.Join(root, "data/raw/riot-archive-euw1")
	backfill := filepath.Join(root, "data/raw/riot-archive")
	for _, dir := range []string{filepath.Join(euw, "samples"), filepath.Join(euw, "lobby-ranks"), filepath.Join(backfill, "lobby-ranks")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	files := map[string]string{
		filepath.Join(euw, "state.json"):                                stateJSON,
		filepath.Join(euw, "seen_matches.txt"):                          "EUW1_1\nEUW1_2\nEUW1_3\n",
		filepath.Join(backfill, "seen_matches.txt"):                     "EUW1_3\nEUW1_9\n",
		filepath.Join(euw, "lobby-ranks/lobby-ranks-EUW1-1.jsonl"):      `{"puuid":"p1"}` + "\n" + `{"puuid":"p2"}` + "\n",
		filepath.Join(backfill, "lobby-ranks/lobby-ranks-EUW1-1.jsonl"): `{"puuid":"p2"}` + "\n" + `{"puuid":"p3"}` + "\n",
		filepath.Join(euw, "samples/samples-EUW1-"+now.Format("20060102")+".jsonl"): sampleLine(now.Add(-time.Minute), "GOLD", "forward_stratified") +
			sampleLine(now.Add(-2*time.Hour), "IRON", "retrospective_stratified") + `{"kind":"rank-poll"}` + "\n" + `{"kind":"archive","partial`,
		filepath.Join(root, ".env"): "OTHER=1\n\nRIOT_API_KEY=RGAPI-00000000-0000-0000-0000-000000000000\n",
	}
	for name, text := range files {
		if err := os.WriteFile(name, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestIndexIsIncremental(t *testing.T) {
	now := time.Now().UTC()
	root := writeFixture(t, now)
	cache, out := t.TempDir(), filepath.Join(t.TempDir(), "index.json")
	index, err := BuildIndex(root, cache, out)
	if err != nil {
		t.Fatal(err)
	}
	if index.BackfillOnly["EUW1"] != 1 || index.BackfillGames != 2 || index.RegionalGames != 3 || index.UniqueGames != 4 || index.Accounts != 3 {
		t.Fatalf("index = %+v", index)
	}
	if p := index.Platforms["EUW1"]; p.Accounts != 2 || p.Tiers["GOLD"] != 1 || p.Regimes["retrospective_stratified"] != 1 {
		t.Fatalf("platform = %+v", p)
	}
	matches := filepath.Join(root, "data/raw/riot-archive-euw1/seen_matches.txt")
	file, _ := os.OpenFile(matches, os.O_APPEND|os.O_WRONLY, 0)
	_, _ = file.WriteString("EUW1_4\n")
	file.Close()
	index, err = BuildIndex(root, cache, out)
	if err != nil || index.UniqueGames != 5 || index.Platforms["EUW1"].Tiers["GOLD"] != 1 {
		t.Fatalf("second run = %+v %v", index, err)
	}
	file, err = os.OpenFile(matches, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = file.WriteString("EUW1_9\n")
	file.Close()
	index, err = BuildIndex(root, cache, out)
	if err != nil || len(index.BackfillOnly) != 0 || index.UniqueGames != 5 {
		t.Fatal(index, err)
	}
}

func TestIndexRecountsWhenACacheFileIsMissing(t *testing.T) {
	appended := map[string][2]string{
		"matches":  {"seen_matches.txt", "EUW1_4\n"},
		"accounts": {"lobby-ranks/lobby-ranks-EUW1-1.jsonl", `{"puuid":"p4"}` + "\n"},
	}
	for kind, row := range appended {
		t.Run(kind, func(t *testing.T) {
			root := writeFixture(t, time.Now().UTC())
			cache, out := t.TempDir(), filepath.Join(t.TempDir(), "index.json")
			if _, err := BuildIndex(root, cache, out); err != nil {
				t.Fatal(err)
			}
			if err := os.Remove(setPath(cache, "riot-archive-euw1", kind)); err != nil {
				t.Fatal(err)
			}
			file, err := os.OpenFile(filepath.Join(root, "data/raw/riot-archive-euw1", row[0]), os.O_APPEND|os.O_WRONLY, 0)
			if err != nil {
				t.Fatal(err)
			}
			_, _ = file.WriteString(row[1])
			file.Close()
			got, err := BuildIndex(root, cache, out)
			if err != nil {
				t.Fatal(err)
			}
			want, err := BuildIndex(root, t.TempDir(), out)
			if err != nil {
				t.Fatal(err)
			}
			got.GeneratedAt = want.GeneratedAt
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("got %+v\nwant %+v", got, want)
			}
		})
	}
}

func TestSnapshotAndKeyRotation(t *testing.T) {
	now := time.Now().UTC()
	root := writeFixture(t, now)
	state := t.TempDir()
	if _, err := BuildIndex(root, t.TempDir(), IndexPath(state)); err != nil {
		t.Fatal(err)
	}
	var commands []string
	riot := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Riot-Token") != "RGAPI-11111111-1111-1111-1111-111111111111" {
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	defer riot.Close()
	m := New(Config{Root: root, StateDir: state})
	m.keyCheckURL = riot.URL
	m.run = func(_ context.Context, name string, args ...string) (string, error) {
		commands = append(commands, name+" "+strings.Join(args, " "))
		if args[1] == "show" {
			return "Id=rift-delta-collect@euw1.service\nActiveState=active\nEnvironment=A=1 COLLECT_MAX_ACTIVE_SEEDS=3\n", nil
		}
		return "", nil
	}
	snapshot, err := m.collect(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	p := snapshot.Platforms[0]
	if p.Platform != "EUW1" || p.Hourly[23] != 1 || p.Hourly[21] != 1 || p.Tiers["5m"]["GOLD"] != 1 || p.Tiers["all"]["IRON"] != 1 ||
		p.SeedCap != 3 || p.Requests != 500 || p.KeyCurrent || snapshot.Totals.UniqueGames != 4 {
		t.Fatalf("platform = %+v totals = %+v", p, snapshot.Totals)
	}
	if p.Level != LevelBad || !strings.Contains(strings.Join(p.Reasons, ";"), "older key") {
		t.Fatalf("diagnosis = %s %v", p.Level, p.Reasons)
	}

	if _, err := m.rotateKey(context.Background(), keyRequest{Key: "RGAPI-22222222-2222-2222-2222-222222222222"}); err == nil {
		t.Fatal("a key Riot rejects was saved")
	}
	if _, err := m.rotateKey(context.Background(), keyRequest{Key: "not a key"}); err == nil {
		t.Fatal("a malformed key was accepted")
	}
	if _, err := m.rotateKey(context.Background(), keyRequest{Key: "RGAPI-11111111-1111-1111-1111-111111111111"}); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(filepath.Join(root, ".env"))
	if string(data) != "RIOT_API_KEY=RGAPI-11111111-1111-1111-1111-111111111111\nOTHER=1\n\n" {
		t.Fatalf(".env = %q", data)
	}
	if info, _ := os.Stat(filepath.Join(root, ".env")); info.Mode().Perm() != 0o600 {
		t.Fatalf(".env mode = %v", info.Mode())
	}
	if last := commands[len(commands)-1]; last != "systemctl --user restart --no-block rift-delta-collect.target" {
		t.Fatalf("restart = %q", last)
	}
	if info := m.keyInfo(); info.Fingerprint != fingerprint("RGAPI-11111111-1111-1111-1111-111111111111") || info.ExpiresAt == nil {
		t.Fatalf("key info = %+v", info)
	}
}

func TestKeyCheckAsksOnceAndNamesTheReason(t *testing.T) {
	calls, status, body := 0, 0, ""
	riot := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.WriteHeader(status)
		w.Write([]byte(body))
	}))
	defer riot.Close()
	m := New(Config{Root: t.TempDir(), StateDir: t.TempDir()})
	m.keyCheckURL = riot.URL
	// web/src/key.test.ts expects the 401 and 503 texts.
	for _, c := range []struct {
		status     int
		body, want string
	}{
		{401, `{"status":{"message":"Unknown apikey"}}`, "Riot does not accept this key yet (HTTP 401: Unknown apikey). Key unchanged. Copy the newest key from developer.riotgames.com, or wait a minute and save it again."},
		{403, "", "Riot rejected the key (HTTP 403: Forbidden). Key unchanged. Copy the newest key from developer.riotgames.com."},
		{503, "", "Riot returned HTTP 503. Key unchanged. Try again later."},
		{429, "", "Riot returned HTTP 429. Key unchanged. Wait a few minutes and save it again."},
		{200, "", ""},
	} {
		calls, status, body = 0, c.status, c.body
		got := ""
		if err := m.checkKey(context.Background(), "RGAPI-33333333-3333-3333-3333-333333333333"); err != nil {
			got = err.Error()
		}
		if got != c.want || calls != 1 {
			t.Fatalf("HTTP %d: %q after %d calls", c.status, got, calls)
		}
	}
}

func TestReplacedSampleFileIsReread(t *testing.T) {
	now := time.Now().UTC()
	dir := t.TempDir()
	name := filepath.Join(dir, "samples-EUW1-"+now.Format("20060102")+".jsonl")
	write := func(tier string) {
		temp := name + ".tmp"
		if err := os.WriteFile(temp, []byte(sampleLine(now.Add(-time.Minute), tier, "x")), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(temp, name); err != nil {
			t.Fatal(err)
		}
	}
	samples := newRecentSamples(dir)
	write("GOLD")
	_ = samples.refresh(now)
	write("IRON")
	_ = samples.refresh(now)
	if _, tiers, _ := samples.recent(now); tiers["1h"]["IRON"] != 1 || tiers["1h"]["GOLD"] != 0 {
		t.Fatalf("tiers = %v", tiers["1h"])
	}
}

func TestRatesCompareSnapshotsOfOneRun(t *testing.T) {
	at := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	entry := func(minute int, requests int64) counter {
		return counter{At: at.Add(time.Duration(minute) * time.Minute), Platforms: map[string]counterPlatform{
			"KR": {UpdatedAt: at.Add(time.Duration(minute/15*15) * time.Minute), Requests: requests}}}
	}
	m := &Module{counters: []counter{{At: at.Add(-time.Hour), Platforms: map[string]counterPlatform{"KR": {Requests: 1}}},
		entry(0, 100), entry(14, 100), entry(15, 700), entry(29, 700)}}
	// The state file was last written at 10:15. Polling it again later must not look idle.
	if before, ok := m.baseline("KR", at.Add(15*time.Minute), at); !ok || before.Requests != 100 {
		t.Fatalf("baseline = %+v %v", before, ok)
	}
	// After a restart the previous run is no baseline.
	if before, ok := m.baseline("KR", at.Add(40*time.Minute), at.Add(35*time.Minute)); ok {
		t.Fatalf("baseline crosses a restart: %+v", before)
	}
}

func TestKeyPauseReasonIsShort(t *testing.T) {
	now := time.Now()
	level, reasons := diagnose(Platform{Unit: "inactive", Status: "paused_key_expired", KeyCurrent: true, SeedCap: 1,
		StopReason: "Riot API returned HTTP 401 for europe.api.riotgames.com/x", LastArchive: &now}, now)
	if level != LevelBad || strings.Join(reasons, ";") != "stopped: Riot rejected the API key" {
		t.Fatalf("diagnosis = %s %v", level, reasons)
	}
	if _, reasons = diagnose(Platform{Unit: "failed", Status: "paused_key_expired", KeyCurrent: true, SeedCap: 1, LastArchive: &now}, now); reasons[0] != "service failed" {
		t.Fatalf("a failed unit is hidden: %v", reasons)
	}
}
