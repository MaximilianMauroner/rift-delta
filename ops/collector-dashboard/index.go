package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

// Index is what the indexer writes for the server: counts that need every archived
// row ever written, which the server cannot hold within its memory budget.
type Index struct {
	GeneratedAt time.Time `json:"generatedAt"`
	// BackfillGames, RegionalGames, and UniqueGames count distinct match IDs.
	BackfillOnly  map[string]int64 `json:"backfillOnly,omitempty"`
	BackfillGames int64            `json:"backfillGames"`
	RegionalGames int64            `json:"regionalGames"`
	UniqueGames   int64            `json:"uniqueGames"`
	// Accounts counts distinct players with a recorded lobby rank.
	Accounts  int64                    `json:"accounts"`
	Platforms map[string]PlatformIndex `json:"platforms"`
}

// PlatformIndex is one collector's all-time counts, keyed by platform (EUW1, ...).
type PlatformIndex struct {
	Accounts int64            `json:"accounts"`
	Tiers    TierCounts       `json:"tiers"`
	Regimes  map[string]int64 `json:"regimes"`
}

// indexState is the indexer's private progress, kept next to the hash sets.
type indexState struct {
	Offsets map[string]fileOffset       `json:"offsets"`
	Tiers   map[string]TierCounts       `json:"tiers"`
	Regimes map[string]map[string]int64 `json:"regimes"`
}

type fileOffset struct {
	Inode uint64 `json:"inode"`
	Pos   int64  `json:"pos"`
}

// BuildIndex reads rows appended since the previous run under root/data/raw and
// writes index.json to out. Distinct match IDs and accounts are kept as sorted
// 64-bit FNV hashes in cache, so a run costs about 8 bytes per distinct value.
func BuildIndex(root, cache, out string) (Index, error) {
	if err := os.MkdirAll(cache, 0o700); err != nil {
		return Index{}, err
	}
	raw := filepath.Join(root, "data/raw")
	sources, err := filepath.Glob(filepath.Join(raw, "riot-archive*"))
	if err != nil {
		return Index{}, err
	}
	state := indexState{Offsets: map[string]fileOffset{}, Tiers: map[string]TierCounts{}, Regimes: map[string]map[string]int64{}}
	statePath := filepath.Join(cache, "state.json")
	if data, err := os.ReadFile(statePath); err == nil {
		_ = json.Unmarshal(data, &state)
	}
	files := map[string]os.FileInfo{}
	for _, source := range sources {
		for _, pattern := range []string{"seen_matches.txt", "samples/samples-*.jsonl", "lobby-ranks/lobby-ranks-*.jsonl"} {
			names, _ := filepath.Glob(filepath.Join(source, pattern))
			for _, name := range names {
				if info, err := os.Stat(name); err == nil {
					files[name] = info
				}
			}
		}
	}
	if replaced(state.Offsets, files) {
		state = indexState{Offsets: map[string]fileOffset{}, Tiers: map[string]TierCounts{}, Regimes: map[string]map[string]int64{}}
		for _, source := range sources {
			for _, kind := range []string{"matches", "accounts"} {
				_ = os.Remove(setPath(cache, filepath.Base(source), kind))
			}
		}
	}
	index := Index{GeneratedAt: time.Now().UTC(), Platforms: map[string]PlatformIndex{}}
	var allMatches, allAccounts, regional [][]uint64
	for _, source := range sources {
		name := filepath.Base(source)
		matches, err := growSet(cache, name, "matches", files, state.Offsets, filepath.Join(source, "seen_matches.txt"), matchHash)
		if err != nil {
			return Index{}, err
		}
		accounts, err := growSet(cache, name, "accounts", files, state.Offsets, filepath.Join(source, "lobby-ranks/lobby-ranks-*.jsonl"), accountHash)
		if err != nil {
			return Index{}, err
		}
		allMatches = append(allMatches, matches)
		allAccounts = append(allAccounts, accounts)
		if name == "riot-archive" {
			index.BackfillGames = int64(len(matches))
			continue
		}
		regional = append(regional, matches)
		platform := strings.ToUpper(strings.TrimPrefix(name, "riot-archive-"))
		if err := countSamples(source, platform, files, &state); err != nil {
			return Index{}, err
		}
		index.Platforms[platform] = PlatformIndex{Accounts: int64(len(accounts)), Tiers: state.Tiers[platform], Regimes: state.Regimes[platform]}
	}
	for _, set := range regional {
		index.RegionalGames += int64(len(set))
	}
	index.UniqueGames = unionSize(allMatches)
	// The legacy archive has match IDs but no sample tiers. Count each
	// backfill-only ID by its region, preferring a regional sample on overlap.
	legacy := filepath.Join(raw, "riot-archive", "seen_matches.txt")
	if info, ok := files[legacy]; ok {
		index.BackfillOnly = map[string]int64{}
		seen := map[uint64]bool{}
		err := readAppended(legacy, info, map[string]fileOffset{}, func(line []byte) {
			hash, ok := matchHash(line)
			if !ok || seen[hash] {
				return
			}
			seen[hash] = true
			for _, set := range regional {
				if _, found := slices.BinarySearch(set, hash); found {
					return
				}
			}
			region, _, valid := strings.Cut(strings.TrimSpace(string(line)), "_")
			if !valid || region == "" {
				region = "Other"
			}
			index.BackfillOnly[region]++
		})
		if err != nil {
			return Index{}, err
		}
	}
	index.Accounts = unionSize(allAccounts)
	data, err := json.Marshal(state)
	if err != nil {
		return Index{}, err
	}
	if err := writeAtomic(statePath, data, 0o600); err != nil {
		return Index{}, err
	}
	data, err = json.MarshalIndent(index, "", "  ")
	if err != nil {
		return Index{}, err
	}
	return index, writeAtomic(out, data, 0o600)
}

func replaced(offsets map[string]fileOffset, files map[string]os.FileInfo) bool {
	for name, offset := range offsets {
		info, ok := files[name]
		if !ok || inode(info) != offset.Inode || info.Size() < offset.Pos {
			return true
		}
	}
	return false
}

func inode(info os.FileInfo) uint64 {
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		return uint64(stat.Ino)
	}
	return 0
}

func setPath(cache, source, kind string) string {
	return filepath.Join(cache, source+"."+kind+".bin")
}

func matchHash(line []byte) (uint64, bool) {
	id := strings.TrimSpace(string(line))
	return fnvHash(id), id != ""
}

func accountHash(line []byte) (uint64, bool) {
	var row struct {
		PUUID string `json:"puuid"`
	}
	if json.Unmarshal(line, &row) != nil || row.PUUID == "" {
		return 0, false
	}
	return fnvHash(row.PUUID), true
}

func fnvHash(value string) uint64 {
	hash := fnv.New64a()
	_, _ = hash.Write([]byte(value))
	return hash.Sum64()
}

// growSet loads a sorted hash set, adds hashes from rows appended to the matching
// files, and saves it again.
func growSet(cache, source, kind string, files map[string]os.FileInfo, offsets map[string]fileOffset, pattern string, hash func([]byte) (uint64, bool)) ([]uint64, error) {
	path := setPath(cache, source, kind)
	set, err := loadSet(path)
	if err != nil {
		return nil, err
	}
	names, _ := filepath.Glob(pattern)
	if set == nil {
		// Without the saved hashes, rows before the offsets would never count again.
		for _, name := range names {
			delete(offsets, name)
		}
	}
	added := false
	for _, name := range names {
		info, ok := files[name]
		if !ok {
			continue
		}
		err := readAppended(name, info, offsets, func(line []byte) {
			if value, ok := hash(line); ok {
				set = append(set, value)
				added = true
			}
		})
		if err != nil {
			return nil, err
		}
	}
	if !added {
		return set, nil
	}
	slices.Sort(set)
	set = slices.Compact(set)
	return set, saveSet(path, set)
}

func countSamples(source, platform string, files map[string]os.FileInfo, state *indexState) error {
	names, _ := filepath.Glob(filepath.Join(source, "samples/samples-*.jsonl"))
	if state.Tiers[platform] == nil {
		state.Tiers[platform] = TierCounts{}
		state.Regimes[platform] = map[string]int64{}
	}
	for _, name := range names {
		info, ok := files[name]
		if !ok {
			continue
		}
		err := readAppended(name, info, state.Offsets, func(line []byte) {
			var row struct {
				Kind   string `json:"kind"`
				Tier   string `json:"tier"`
				Regime string `json:"regime"`
			}
			if json.Unmarshal(line, &row) == nil && row.Kind == "archive" {
				state.Tiers[platform][row.Tier]++
				state.Regimes[platform][row.Regime]++
			}
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// readAppended calls visit for each complete line after the stored offset and
// advances the offset. The file size is taken from info, so a line written during
// the run is read next time.
func readAppended(name string, info os.FileInfo, offsets map[string]fileOffset, visit func([]byte)) error {
	offset := offsets[name]
	if offset.Pos >= info.Size() {
		offsets[name] = fileOffset{Inode: inode(info), Pos: offset.Pos}
		return nil
	}
	file, err := os.Open(name)
	if err != nil {
		return err
	}
	defer file.Close()
	if _, err := file.Seek(offset.Pos, io.SeekStart); err != nil {
		return err
	}
	reader := bufio.NewReaderSize(io.LimitReader(file, info.Size()-offset.Pos), 64<<10)
	pos := offset.Pos
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 && line[len(line)-1] == '\n' {
			pos += int64(len(line))
			visit(line)
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
	}
	offsets[name] = fileOffset{Inode: inode(info), Pos: pos}
	return nil
}

func loadSet(path string) ([]uint64, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if len(data)%8 != 0 {
		return nil, fmt.Errorf("%s is truncated", path)
	}
	set := make([]uint64, len(data)/8)
	for i := range set {
		set[i] = binary.LittleEndian.Uint64(data[i*8:])
	}
	return set, nil
}

func saveSet(path string, set []uint64) error {
	data := make([]byte, len(set)*8)
	for i, value := range set {
		binary.LittleEndian.PutUint64(data[i*8:], value)
	}
	return writeAtomic(path, data, 0o600)
}

// unionSize counts distinct values across sorted sets by merging them.
func unionSize(sets [][]uint64) int64 {
	positions := make([]int, len(sets))
	var count int64
	for {
		smallest, found := uint64(0), false
		for i, set := range sets {
			if positions[i] < len(set) && (!found || set[positions[i]] < smallest) {
				smallest, found = set[positions[i]], true
			}
		}
		if !found {
			return count
		}
		count++
		for i, set := range sets {
			if positions[i] < len(set) && set[positions[i]] == smallest {
				positions[i]++
			}
		}
	}
}

func writeAtomic(path string, data []byte, mode os.FileMode) error {
	temp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	if _, err := temp.Write(data); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Chmod(mode); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	return os.Rename(temp.Name(), path)
}
