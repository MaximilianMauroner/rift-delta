# Offline research tools

These tools retain evidence and check forecast consumers. Running them does not adopt a model or authorize trading.

## Import a closed study

Use a `research-intake-spec-v1` JSON spec. See the parser in `tools/research/intake.py` for fields. List every file you intend to retain, including reviews and failed checks. Pin the exact spec SHA-256 outside the destination before first import. Keep any pinned sibling dependency bundle alongside it.

```sh
python3 -B tools/research/intake.py freeze --root "$DESTINATION" --spec "$SPEC" --sha256 "$SPEC_SHA256"
python3 -B tools/research/intake.py import --root "$DESTINATION" --inventory "$DESTINATION/inventory.json" --sha256 "$INVENTORY_SHA256"
python3 -B tools/research/intake.py verify --root "$DESTINATION" --sha256 "$INVENTORY_SHA256"
```

Freeze reports `manifestSha256`, the inventory hash. Retain it outside the archive. Reuse the same spec for an existing destination. Review the reference report before acceptance and declare the combined scope. A valid reference scan does not prove that arbitrary scripts rerun.

## Check an exact forecast export

Create a `forecast-consumer-parity-v1` configuration for the Gamba consumer and actual pinned exporter. See the parser in `tools/research/forecast-parity.ts` and its test fixtures. Pin the configuration hash outside the export.

```sh
node --import tsx tools/research/forecast-parity.ts --config "$CONFIG" --sha256 "$CONFIG_SHA256"
```

For a synthetic example with real exporter/consumer code, use a new directory:

```sh
node --import tsx tools/research/synthetic-parity.ts --output "$NEW_DIRECTORY" --consumer-root "$GAMBA_ROOT"
```

The example reports replay work separately from saved-state parity. Use its output configuration to repeat the parity check without replay. Synthetic acceptance does not establish historical or prospective validity. Preserve the original timestamps on retained receipts, including those flagged as noncausal.

Set `GAMBA_CONSUMER_ROOT` if the consumer checkout is not beside this repo. Run:

```sh
node --import tsx --test tests/researchIntake.test.mjs tests/forecastConsumerParity.test.ts
```
