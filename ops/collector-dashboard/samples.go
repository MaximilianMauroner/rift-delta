package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Tiers are the ranked tiers, highest first.
var Tiers = []string{"CHALLENGER", "GRANDMASTER", "MASTER", "DIAMOND", "EMERALD", "PLATINUM", "GOLD", "SILVER", "BRONZE", "IRON"}

var tierIndex = func() map[string]uint8 {
	index := map[string]uint8{}
	for i, tier := range Tiers {
		index[tier] = uint8(i)
	}
	return index
}()

const window = 25 * time.Hour

var errReplaced = errors.New("sample file was replaced")

type archived struct {
	at   int64 // unix seconds
	tier uint8
}

// recentSamples follows the daily sample files of one platform and keeps archived
// games from the last 25 hours. It reads only bytes appended since the last refresh.
type recentSamples struct {
	dir     string
	offsets map[string]fileOffset
	games   []archived
}

func newRecentSamples(dir string) *recentSamples {
	return &recentSamples{dir: dir, offsets: map[string]fileOffset{}}
}

func (s *recentSamples) refresh(now time.Time) error {
	names, err := filepath.Glob(filepath.Join(s.dir, "samples-*.jsonl"))
	if err != nil {
		return err
	}
	cutoff := now.Add(-window)
	oldest := cutoff.UTC().Format("20060102")
	for _, name := range names {
		day := strings.TrimSuffix(name[strings.LastIndex(name, "-")+1:], ".jsonl")
		if day < oldest {
			continue
		}
		if err := s.follow(name); errors.Is(err, errReplaced) {
			s.offsets, s.games = map[string]fileOffset{}, nil
			return s.refresh(now)
		} else if err != nil {
			return err
		}
	}
	for name := range s.offsets {
		day := strings.TrimSuffix(name[strings.LastIndex(name, "-")+1:], ".jsonl")
		if day < oldest {
			delete(s.offsets, name)
		}
	}
	keep := s.games[:0]
	for _, game := range s.games {
		if game.at >= cutoff.Unix() {
			keep = append(keep, game)
		}
	}
	s.games = keep
	return nil
}

func (s *recentSamples) follow(name string) error {
	file, err := os.Open(name)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	previous, seen := s.offsets[name]
	if seen && (previous.Inode != inode(info) || info.Size() < previous.Pos) {
		return errReplaced
	}
	offset := previous.Pos
	if _, err := file.Seek(offset, io.SeekStart); err != nil {
		return err
	}
	reader := bufio.NewReaderSize(file, 64<<10)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) == 0 || line[len(line)-1] != '\n' {
			break // an incomplete last line is read again on the next refresh
		}
		offset += int64(len(line))
		if game, ok := parseSample(line); ok {
			s.games = append(s.games, game)
		}
		if err != nil {
			break
		}
	}
	s.offsets[name] = fileOffset{Inode: inode(info), Pos: offset}
	return nil
}

var archiveKind = []byte(`"kind":"archive"`)

func parseSample(line []byte) (archived, bool) {
	if !bytes.Contains(line, archiveKind) {
		return archived{}, false
	}
	var row struct {
		Kind       string `json:"kind"`
		ArchivedAt string `json:"archivedAt"`
		Tier       string `json:"tier"`
	}
	if json.Unmarshal(line, &row) != nil || row.Kind != "archive" {
		return archived{}, false
	}
	at, err := time.Parse(time.RFC3339Nano, row.ArchivedAt)
	tier, known := tierIndex[row.Tier]
	if err != nil || !known {
		return archived{}, false
	}
	return archived{at: at.Unix(), tier: tier}, true
}

// TierCounts maps a tier to games.
type TierCounts map[string]int64

// recent summarizes the window: games per hour for 24 hours (oldest first), and tier
// counts for the last 5 minutes, hour, and 24 hours.
func (s *recentSamples) recent(now time.Time) (hourly []int64, tiers map[string]TierCounts, last *time.Time) {
	hourly = make([]int64, 24)
	tiers = map[string]TierCounts{"5m": {}, "1h": {}, "24h": {}}
	end := now.Unix()
	var latest int64
	for _, game := range s.games {
		age := end - game.at
		if age < 0 || age >= 24*3600 {
			continue
		}
		tier := Tiers[game.tier]
		hourly[23-age/3600]++
		tiers["24h"][tier]++
		if age < 3600 {
			tiers["1h"][tier]++
		}
		if age < 300 {
			tiers["5m"][tier]++
		}
	}
	for _, game := range s.games {
		if game.at > latest && game.at <= end {
			latest = game.at
		}
	}
	if latest > 0 {
		at := time.Unix(latest, 0).UTC()
		last = &at
	}
	return hourly, tiers, last
}
