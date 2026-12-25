package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	refreshEvery = time.Minute
	// budgetPerMinute is the development key limit per routing host: 92 requests per 124 seconds.
	budgetPerMinute = 92.0 / 124.0 * 60.0
	defaultSeedCap  = 8000
	archiveStall    = 30 * time.Minute
	rateBaseline    = 5 * time.Minute
	rateHistory     = 2 * time.Hour
)

// Rates is request activity between two state snapshots of one collector run, at least five minutes apart.
type Rates struct {
	RequestsPerMinute float64 `json:"requestsPerMinute"`
	BudgetShare       float64 `json:"budgetShare"`
	RateLimited       int64   `json:"rateLimited"`
	WindowMinutes     float64 `json:"windowMinutes"`
}

// Platform is one regional collector.
type Platform struct {
	Platform       string                `json:"platform"`
	RoutingHost    string                `json:"routingHost"`
	Level          Level                 `json:"level"`
	Reasons        []string              `json:"reasons"`
	Unit           string                `json:"unit"`
	Status         string                `json:"status"`
	StopReason     string                `json:"stopReason,omitempty"`
	KeyCurrent     bool                  `json:"keyCurrent"`
	Games          int64                 `json:"games"`
	Accounts       int64                 `json:"accounts"`
	SeedsEnrolled  int64                 `json:"seedsEnrolled"`
	ForwardShare   *float64              `json:"forwardShare"`
	LobbyRankShare *float64              `json:"lobbyRankShare"`
	Requests       int64                 `json:"requests"`
	RateLimited    int64                 `json:"rateLimited"`
	Rates          *Rates                `json:"rates"`
	Seeds          int                   `json:"seeds"`
	SeedCap        int                   `json:"seedCap"`
	Pending        int                   `json:"pending"`
	NextCheck      *time.Time            `json:"nextCheck"`
	LastArchive    *time.Time            `json:"lastArchive"`
	OffloadedBytes int64                 `json:"offloadedBytes"`
	LocalBytes     int64                 `json:"localBytes"`
	Hourly         []int64               `json:"hourly"`
	Tiers          map[string]TierCounts `json:"tiers"`
}

// Totals are fleet-wide collector numbers.
type Totals struct {
	UniqueGames    int64            `json:"uniqueGames"`
	BackfillOnly   map[string]int64 `json:"backfillOnly,omitempty"`
	BackfillGames  int64            `json:"backfillGames"`
	RegionalGames  int64            `json:"regionalGames"`
	Duplicates     int64            `json:"duplicates"`
	Accounts       int64            `json:"accounts"`
	LastHour       int64            `json:"lastHour"`
	Last24h        int64            `json:"last24h"`
	Last5m         int64            `json:"last5m"`
	SeedsEnrolled  int64            `json:"seedsEnrolled"`
	OffloadedBytes int64            `json:"offloadedBytes"`
}

// Snapshot is the Rift Delta read model.
type Snapshot struct {
	GeneratedAt     time.Time  `json:"generatedAt"`
	IndexedAt       *time.Time `json:"indexedAt"`
	Healthy         int        `json:"healthy"`
	Key             KeyInfo    `json:"key"`
	Totals          Totals     `json:"totals"`
	Tiers           []string   `json:"tiers"`
	BudgetPerMinute float64    `json:"budgetPerMinute"`
	Platforms       []Platform `json:"platforms"`
}

// Config locates the rift-delta checkout and the hub's private state.
type Config struct {
	// Root is the rift-delta main checkout that holds data/raw and .env.
	Root string
	// StateDir holds the indexer output, the key record, and request counters.
	StateDir string
}

type counter struct {
	At        time.Time                  `json:"at"`
	Platforms map[string]counterPlatform `json:"platforms"`
}

type counterPlatform struct {
	// UpdatedAt is when the collector wrote these counters. It writes them about every 15 minutes.
	UpdatedAt   time.Time `json:"updatedAt"`
	Requests    int64     `json:"requests"`
	RateLimited int64     `json:"rateLimited"`
}

// Module is the Rift Delta module.
type Module struct {
	root        string
	envFile     string
	keyRecord   string
	indexFile   string
	countsFile  string
	keyCheckURL string
	run         Runner
	cache       Cached[Snapshot]

	mu       sync.Mutex
	samples  map[string]*recentSamples
	counters []counter
}

// New returns the Rift Delta module. Call Start to refresh it every minute.
func New(config Config) *Module {
	m := &Module{
		root: config.Root, envFile: filepath.Join(config.Root, ".env"),
		keyRecord: filepath.Join(config.StateDir, "riftdelta-key.json"), indexFile: IndexPath(config.StateDir),
		countsFile: filepath.Join(config.StateDir, "riftdelta-counters.json"), keyCheckURL: keyCheckURL,
		run: Run, cache: Cached[Snapshot]{TTL: refreshEvery}, samples: map[string]*recentSamples{},
	}
	if data, err := os.ReadFile(m.countsFile); err == nil {
		_ = json.Unmarshal(data, &m.counters)
	}
	return m
}

// IndexPath is where the indexer writes and the server reads index.json.
func IndexPath(stateDir string) string { return filepath.Join(stateDir, "riftdelta-index.json") }

func (m *Module) Manifest() Manifest {
	return Manifest{ID: "rift-delta", Title: "Rift Delta", Icon: "radar",
		Description: "Riot match collectors: health, ingestion speed, tier mix, and the Riot API key."}
}

func (m *Module) Status(ctx context.Context) Status {
	snapshot, err := m.cache.Get(ctx, m.collect)
	if err != nil {
		return Status{Level: LevelBad, Headline: "Could not read the collectors."}
	}
	status := Status{Level: LevelOK, Featured: true,
		Headline: fmt.Sprintf("%d/%d collectors healthy · %s games in 24 h", snapshot.Healthy, len(snapshot.Platforms), thousands(snapshot.Totals.Last24h)),
		Metrics: []Metric{
			{Label: "Unique games", Value: thousands(snapshot.Totals.UniqueGames), Hint: thousands(snapshot.Totals.LastHour) + " last hour"},
			{Label: "Last hour", Value: thousands(snapshot.Totals.LastHour), Unit: "games"},
		}}
	if len(snapshot.Platforms) > 0 {
		status.Activity = &Activity{Title: "Collector activity", Unit: "Games per hour"}
	}
	for _, platform := range snapshot.Platforms {
		status.Activity.Series = append(status.Activity.Series, Series{Label: platform.Platform, Hourly: platform.Hourly})
		status.Level = Worst(status.Level, platform.Level)
		for _, reason := range platform.Reasons {
			status.Attention = append(status.Attention, Attention{Level: platform.Level, Message: platform.Platform + " · " + reason, Link: "/rift-delta"})
		}
	}
	if expires := snapshot.Key.ExpiresAt; expires != nil && time.Until(*expires) < 2*time.Hour {
		status.Level = Worst(status.Level, LevelWarn)
		status.Attention = append(status.Attention, Attention{Level: LevelWarn,
			Message: "Riot key expires", At: expires, Link: "/rift-delta?key=1"})
	}
	return status
}

func (m *Module) collect(ctx context.Context) (Snapshot, error) {
	now := time.Now().UTC()
	key := m.keyInfo()
	dirs, err := filepath.Glob(filepath.Join(m.root, "data/raw/riot-archive-*"))
	if err != nil {
		return Snapshot{}, err
	}
	var index Index
	if data, err := os.ReadFile(m.indexFile); err == nil {
		_ = json.Unmarshal(data, &index)
	}
	units := m.units(ctx, dirs)
	snapshot := Snapshot{GeneratedAt: now, Key: key, Tiers: Tiers, BudgetPerMinute: budgetPerMinute, Platforms: []Platform{}}
	if !index.GeneratedAt.IsZero() {
		snapshot.IndexedAt = &index.GeneratedAt
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	sample := counter{At: now, Platforms: map[string]counterPlatform{}}
	for _, dir := range dirs {
		state, err := readState(filepath.Join(dir, "state.json"))
		if err != nil {
			continue
		}
		name := filepath.Base(dir)
		recent := m.samples[name]
		if recent == nil {
			recent = newRecentSamples(filepath.Join(dir, "samples"))
			m.samples[name] = recent
		}
		if err := recent.refresh(now); err != nil {
			slog.Warn("rift delta samples", "platform", state.Platform, "error", err)
		}
		unit := units[strings.ToLower(state.Platform)]
		platform := m.platform(state, recent, unit, index.Platforms[state.Platform], key, now)
		sample.Platforms[platform.Platform] = counterPlatform{UpdatedAt: state.UpdatedAt, Requests: platform.Requests, RateLimited: platform.RateLimited}
		if before, ok := m.baseline(platform.Platform, state.UpdatedAt, unit.started); ok && platform.Requests >= before.Requests && platform.RateLimited >= before.RateLimited {
			minutes := state.UpdatedAt.Sub(before.UpdatedAt).Minutes()
			perMinute := float64(platform.Requests-before.Requests) / minutes
			platform.Rates = &Rates{RequestsPerMinute: perMinute, BudgetShare: perMinute / budgetPerMinute,
				RateLimited: platform.RateLimited - before.RateLimited, WindowMinutes: minutes}
		}
		platform.Level, platform.Reasons = diagnose(platform, now)
		if platform.Level == LevelOK {
			snapshot.Healthy++
		}
		snapshot.Platforms = append(snapshot.Platforms, platform)
		totals := &snapshot.Totals
		totals.LastHour += platform.Hourly[23]
		totals.SeedsEnrolled += platform.SeedsEnrolled
		totals.OffloadedBytes += platform.OffloadedBytes
		for _, count := range platform.Hourly {
			totals.Last24h += count
		}
		for _, count := range platform.Tiers["5m"] {
			totals.Last5m += count
		}
	}
	sort.Slice(snapshot.Platforms, func(i, j int) bool { return snapshot.Platforms[i].Platform < snapshot.Platforms[j].Platform })
	snapshot.Totals.UniqueGames, snapshot.Totals.BackfillGames, snapshot.Totals.RegionalGames = index.UniqueGames, index.BackfillGames, index.RegionalGames
	snapshot.Totals.BackfillOnly = index.BackfillOnly
	snapshot.Totals.Duplicates = index.BackfillGames + index.RegionalGames - index.UniqueGames
	snapshot.Totals.Accounts = index.Accounts
	m.remember(sample)
	return snapshot, nil
}

func (m *Module) platform(state collectorState, recent *recentSamples, unit unitInfo, indexed PlatformIndex, key KeyInfo, now time.Time) Platform {
	routing := strings.ToLower(state.Routing) + ".api.riotgames.com"
	var limited int64
	for _, count := range state.RateLimitedByHost {
		limited += count
	}
	hourly, tiers, last := recent.recent(now)
	if indexed.Tiers != nil {
		tiers["all"] = indexed.Tiers
	} else {
		tiers["all"] = TierCounts{}
	}
	platform := Platform{
		Platform: state.Platform, RoutingHost: routing, Unit: unit.state, Status: state.Status, KeyCurrent: state.KeyFingerprint == key.Fingerprint,
		Games: state.MatchesArchived, Accounts: indexed.Accounts, SeedsEnrolled: state.SeedsEnrolled,
		Requests: state.RequestsByHost[routing], RateLimited: limited, Seeds: state.Seeds, SeedCap: unit.seedCap, Pending: state.Pending,
		LastArchive: last, OffloadedBytes: state.OffloadedBytes, LocalBytes: state.LocalDiskBytes, Hourly: hourly, Tiers: tiers,
	}
	if state.LastStopReason != nil {
		platform.StopReason = *state.LastStopReason
	}
	if state.NextCheckMs > 0 {
		next := time.UnixMilli(state.NextCheckMs).UTC()
		platform.NextCheck = &next
	}
	var archivedAll int64
	for _, count := range indexed.Regimes {
		archivedAll += count
	}
	if archivedAll > 0 {
		share := float64(indexed.Regimes["forward_stratified"]) / float64(archivedAll)
		platform.ForwardShare = &share
	}
	if state.MatchesArchived > 0 {
		share := float64(state.LobbyRows) / float64(state.MatchesArchived*10)
		platform.LobbyRankShare = &share
	}
	return platform
}

func diagnose(p Platform, now time.Time) (Level, []string) {
	var bad, warn []string
	if p.Unit != "" && p.Unit != "active" && (p.Unit != "inactive" || p.Status == "running") {
		bad = append(bad, "service "+p.Unit)
	}
	if p.Status != "running" {
		reason := p.StopReason
		if reason == "" {
			reason = p.Status
		}
		if p.Status == "paused_key_expired" {
			// StopReason keeps the full request path for the tooltip.
			reason = "Riot rejected the API key"
		}
		bad = append(bad, "stopped: "+reason)
	}
	if !p.KeyCurrent {
		bad = append(bad, "running on an older key")
	}
	if p.Seeds >= p.SeedCap && p.Pending == 0 && p.NextCheck != nil && p.NextCheck.After(now) {
		warn = append(warn, fmt.Sprintf("seed cap reached (%s), next check in %d min", thousands(int64(p.SeedCap)), int(p.NextCheck.Sub(now).Minutes())))
	}
	if p.LastArchive == nil {
		warn = append(warn, "no archived game in 25 h")
	} else if since := now.Sub(*p.LastArchive); since >= archiveStall {
		warn = append(warn, fmt.Sprintf("no archived game for %d min", int(since.Minutes())))
	}
	if p.Rates != nil && len(bad) == 0 && p.Rates.BudgetShare < 0.5 {
		warn = append(warn, fmt.Sprintf("used %.0f%% of the request budget", 100*p.Rates.BudgetShare))
	}
	reasons := append(bad, warn...)
	if reasons == nil {
		reasons = []string{}
	}
	switch {
	case len(bad) > 0:
		return LevelBad, reasons
	case len(warn) > 0:
		return LevelWarn, reasons
	}
	return LevelOK, reasons
}

// baseline is the newest state snapshot from the same collector run that is at least
// five minutes older than the current one. Earlier runs would count downtime as idle time.
func (m *Module) baseline(platform string, updatedAt, started time.Time) (counterPlatform, bool) {
	for i := len(m.counters) - 1; i >= 0; i-- {
		before, ok := m.counters[i].Platforms[platform]
		if ok && !before.UpdatedAt.IsZero() && !before.UpdatedAt.Before(started) && updatedAt.Sub(before.UpdatedAt) >= rateBaseline {
			return before, true
		}
	}
	return counterPlatform{}, false
}

func (m *Module) remember(sample counter) {
	if n := len(m.counters); n > 0 && sample.At.Sub(m.counters[n-1].At) < 50*time.Second {
		return
	}
	keep := m.counters[:0]
	for _, c := range m.counters {
		if sample.At.Sub(c.At) < rateHistory {
			keep = append(keep, c)
		}
	}
	m.counters = append(keep, sample)
	if data, err := json.Marshal(m.counters); err == nil {
		_ = writeAtomic(m.countsFile, data, 0o600)
	}
}

type unitInfo struct {
	state   string
	started time.Time
	seedCap int
}

// units reads each collector's systemd state and its COLLECT_MAX_ACTIVE_SEEDS, where a later drop-in wins.
func (m *Module) units(ctx context.Context, dirs []string) map[string]unitInfo {
	out := map[string]unitInfo{}
	var names []string
	for _, dir := range dirs {
		platform := strings.TrimPrefix(filepath.Base(dir), "riot-archive-")
		out[platform] = unitInfo{seedCap: defaultSeedCap}
		names = append(names, "rift-delta-collect@"+platform+".service")
	}
	if len(names) == 0 {
		return out
	}
	text, err := m.run(ctx, "systemctl", append([]string{"--user", "show", "--timestamp=unix", "-p", "Id,ActiveState,ActiveEnterTimestamp,Environment", "--"}, names...)...)
	if err != nil {
		return out
	}
	for _, block := range strings.Split(text, "\n\n") {
		var id string
		info := unitInfo{seedCap: defaultSeedCap}
		for _, line := range strings.Split(block, "\n") {
			key, value, _ := strings.Cut(line, "=")
			switch key {
			case "Id":
				id = value
			case "ActiveState":
				info.state = value
			case "ActiveEnterTimestamp":
				if seconds, err := strconv.ParseInt(strings.TrimPrefix(value, "@"), 10, 64); err == nil {
					info.started = time.Unix(seconds, 0)
				}
			case "Environment":
				for _, item := range strings.Fields(value) {
					if seeds, ok := strings.CutPrefix(item, "COLLECT_MAX_ACTIVE_SEEDS="); ok {
						if cap, err := strconv.Atoi(seeds); err == nil {
							info.seedCap = cap
						}
					}
				}
			}
		}
		if platform, ok := strings.CutPrefix(strings.TrimSuffix(id, ".service"), "rift-delta-collect@"); ok {
			out[platform] = info
		}
	}
	return out
}

func thousands(n int64) string {
	text := strconv.FormatInt(n, 10)
	for i := len(text) - 3; i > 0 && text[i-1] != '-'; i -= 3 {
		text = text[:i] + "," + text[i:]
	}
	return text
}
