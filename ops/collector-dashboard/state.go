package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"time"
)

// collectorState is the part of a collector's state.json the hub reads. Seeds,
// pending matches, and lobby ranks are streamed, so a large state file never sits in
// memory as a whole.
type collectorState struct {
	Platform          string
	Routing           string
	Status            string
	LastStopReason    *string
	KeyFingerprint    string
	UpdatedAt         time.Time
	MatchesArchived   int64
	RequestsByHost    map[string]int64
	RateLimitedByHost map[string]int64
	OffloadedBytes    int64
	LocalDiskBytes    int64
	SeedsEnrolled     int64
	LobbyRows         int64
	Seeds             int
	NextCheckMs       int64
	Pending           int
}

func readState(path string) (collectorState, error) {
	file, err := os.Open(path)
	if err != nil {
		return collectorState{}, err
	}
	defer file.Close()
	return decodeState(bufio.NewReaderSize(file, 64<<10))
}

func decodeState(reader io.Reader) (collectorState, error) {
	var state collectorState
	decoder := json.NewDecoder(reader)
	if err := expectDelim(decoder, '{'); err != nil {
		return state, err
	}
	for decoder.More() {
		token, err := decoder.Token()
		if err != nil {
			return state, err
		}
		key, _ := token.(string)
		switch key {
		case "platform":
			err = decoder.Decode(&state.Platform)
		case "routing":
			err = decoder.Decode(&state.Routing)
		case "status":
			err = decoder.Decode(&state.Status)
		case "lastStopReason":
			err = decoder.Decode(&state.LastStopReason)
		case "keyFingerprint":
			err = decoder.Decode(&state.KeyFingerprint)
		case "updatedAt":
			err = decoder.Decode(&state.UpdatedAt)
		case "matchesArchived":
			err = decoder.Decode(&state.MatchesArchived)
		case "requestsByHost":
			err = decoder.Decode(&state.RequestsByHost)
		case "rateLimitedByHost":
			err = decoder.Decode(&state.RateLimitedByHost)
		case "offloadedBytesTotal":
			err = decoder.Decode(&state.OffloadedBytes)
		case "localDiskBytes":
			err = decoder.Decode(&state.LocalDiskBytes)
		case "strata":
			var strata map[string]struct {
				SeedsEnrolled int64 `json:"seedsEnrolled"`
			}
			err = decoder.Decode(&strata)
			for _, stratum := range strata {
				state.SeedsEnrolled += stratum.SeedsEnrolled
			}
		case "lobbyRanks":
			err = eachMember(decoder, func(member string) error {
				if member != "stats" {
					return skip(decoder)
				}
				var stats map[string]float64
				if err := decoder.Decode(&stats); err != nil {
					return err
				}
				for _, source := range []string{"ladder", "cache", "lookup"} {
					state.LobbyRows += int64(stats["rows_"+source])
				}
				return nil
			})
		case "seeds":
			err = eachElement(decoder, func() error {
				var seed struct {
					ChecksAtMs []int64 `json:"checksAtMs"`
				}
				if err := decoder.Decode(&seed); err != nil {
					return err
				}
				state.Seeds++
				if len(seed.ChecksAtMs) > 0 && (state.NextCheckMs == 0 || seed.ChecksAtMs[0] < state.NextCheckMs) {
					state.NextCheckMs = seed.ChecksAtMs[0]
				}
				return nil
			})
		case "pending":
			err = eachElement(decoder, func() error {
				state.Pending++
				return skip(decoder)
			})
		default:
			err = skip(decoder)
		}
		if err != nil {
			return state, fmt.Errorf("state.json %s: %w", key, err)
		}
	}
	return state, nil
}

func expectDelim(decoder *json.Decoder, want json.Delim) error {
	token, err := decoder.Token()
	if err != nil {
		return err
	}
	if delim, ok := token.(json.Delim); !ok || delim != want {
		return fmt.Errorf("expected %q", want)
	}
	return nil
}

func eachElement(decoder *json.Decoder, visit func() error) error {
	if err := expectDelim(decoder, '['); err != nil {
		return err
	}
	for decoder.More() {
		if err := visit(); err != nil {
			return err
		}
	}
	return expectDelim(decoder, ']')
}

func eachMember(decoder *json.Decoder, visit func(string) error) error {
	if err := expectDelim(decoder, '{'); err != nil {
		return err
	}
	for decoder.More() {
		token, err := decoder.Token()
		if err != nil {
			return err
		}
		key, _ := token.(string)
		if err := visit(key); err != nil {
			return err
		}
	}
	return expectDelim(decoder, '}')
}

// skip consumes one JSON value token by token, so nested values are never buffered whole.
func skip(decoder *json.Decoder) error {
	depth := 0
	for {
		token, err := decoder.Token()
		if err != nil {
			return err
		}
		if delim, ok := token.(json.Delim); ok {
			if delim == '{' || delim == '[' {
				depth++
			} else {
				depth--
			}
		}
		if depth == 0 {
			return nil
		}
	}
}
