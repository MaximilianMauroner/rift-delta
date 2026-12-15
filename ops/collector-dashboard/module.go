package main

import "time"

// Level is the health of a module, a machine, or one item inside a module.
type Level string

const (
	LevelOK      Level = "ok"
	LevelWarn    Level = "warn"
	LevelBad     Level = "bad"
	LevelUnknown Level = "unknown"
)

// Worst returns the more severe of two levels.
func Worst(a, b Level) Level {
	rank := map[Level]int{LevelOK: 0, LevelUnknown: 1, LevelWarn: 2, LevelBad: 3}
	if rank[b] > rank[a] {
		return b
	}
	return a
}

// Manifest describes a module to the web app's navigation.
type Manifest struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Description string `json:"description"`
	// Icon is a Lucide icon name the web app renders next to the title.
	Icon string `json:"icon"`
}

// Metric is one headline number on the overview.
type Metric struct {
	Label string `json:"label"`
	Value string `json:"value"`
	Unit  string `json:"unit,omitempty"`
	Hint  string `json:"hint,omitempty"`
}

// Attention is one item that needs Max, listed on the overview.
type Attention struct {
	Level   Level  `json:"level"`
	Message string `json:"message"`
	// Link is a web app path, for example /services?unit=foo.service.
	Link string `json:"link,omitempty"`
	// At is a time the message refers to. Fleet Hub appends it in the viewer's time zone.
	At *time.Time `json:"at,omitempty"`
}

type Activity struct {
	Title  string   `json:"title"`
	Unit   string   `json:"unit"`
	Series []Series `json:"series"`
}

type Series struct {
	Label  string  `json:"label"`
	Hourly []int64 `json:"hourly"`
}

// Status is what a module reports for the overview.
type Status struct {
	Level     Level       `json:"level"`
	Activity  *Activity   `json:"activity,omitempty"`
	Featured  bool        `json:"featured,omitempty"`
	Headline  string      `json:"headline"`
	Metrics   []Metric    `json:"metrics"`
	Attention []Attention `json:"attention"`
}
