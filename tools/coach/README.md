# Ranked account reader

The account reader builds a champion pool from ranked solo queue match history. It groups games by champion and Riot team position. Each row includes wins, the last game and patch, games in the last 30 days, and all patches in the sample. The merged pool counts a game once per account, even if an account appears more than once in the input.

Use the reader only for accounts you are authorized to collect. It uses the collector's key loader and shared regional rate limiter. Set `COLLECT_SHARED_DIR` to the same directory as the collectors and `COLLECT_ENV_FILE` to the collector's environment file.

```sh
COLLECT_ENV_FILE=/path/to/.env COLLECT_SHARED_DIR="$XDG_RUNTIME_DIR/rift-delta-collect" \
  python3 tools/coach/accounts.py --riot-id 'Name#TAG' --platform EUW1 --max-games 200
```

To merge accounts, use `--accounts-file` instead of `--riot-id` and `--platform`. The JSON file can contain `{"region":"EUW1","accounts":["Name#TAG"]}`. For accounts on different platforms, use `{"accounts":[{"riotId":"Name#TAG","platform":"EUW1"}]}`. Add `--output /path/to/pool.json` to write the result to a file.

The default cache is `/home/codex/work/rift-delta/data/derived/coach/accounts`. Override it with `--cache-dir`. Cached match details are reused; account resolution and the match ID list are refreshed on each run. Cache files contain player identifiers and match data. Keep them private and outside Git. The reader does not fetch current rank.

Run the offline tests with `python3 -B -m unittest discover -s tools/coach`.
