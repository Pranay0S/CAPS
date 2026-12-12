# IV-pump attack dataset

Labelled recordings of the virtual IV pump under normal operation, benign operator actions, a physical fault, and seven cyber attacks. It is used to train and evaluate the IDS-RNN attack detector in this folder.

## Getting it

**Option A: unpack the included copy.** `ml/ivpump_dataset.zip` (25.2 MB) holds the exact files used for the reported results.

```sh
py -3.13 -m zipfile -e ml/ivpump_dataset.zip ml/     # creates ml/data/{train,val,test}/
```

SHA-256 of the zip: `3e9c01e2695e707573ff3d116443766361c625ae7cdaf1ee280cdb3bf5a38348`

**Option B: regenerate it.** The generator is deterministic: every run is seeded, and regenerating from the same source produces byte-identical files (checked for all 660 files).

```sh
cmake -S firmware -B firmware/build -G Ninja && cmake --build firmware/build
py -3.13 ml/gen_dataset.py        # about 15 s; writes ml/data/{train,val,test}/
```

## Contents

| Split | Runs | Samples | Seeds | Purpose |
|---|---|---|---|---|
| `train` | 240 | 720,000 | 1000–1239 | fitting the weights |
| `val` | 30 | 90,000 | 101000–101029 | choosing the epoch and alert threshold |
| `test` | 60 | 180,000 | 201000–201059 | reported results only |

Each run is 5 simulated minutes at one sample per 100 ms (3,000 rows). Each run is two CSV files with matching rows:

- **`run_<seed>_telemetry.csv`**: only data the pump firmware itself produces or observes. This is the model input.
  `tick_ms, state, alarm, target_rate, flow_meas, flow_seq, flow_ok, pressure_meas, pressure_seq, pressure_ok, volume_est, vtbi, duty`
- **`run_<seed>_labels.csv`**: ground truth only the simulator knows. These are training targets and are never used as input.
  `tick_ms, attack, fault, anomaly, flow_true, pressure_true, volume_true`

| Column | Unit / values |
|---|---|
| `tick_ms` | ms since the simulator started |
| `state` | `IDLE`, `RUNNING`, `PAUSED`, `ALARM`, `COMPLETE` |
| `alarm` | `NONE`, `OCCLUSION`, `SENSOR_TIMEOUT`, `SENSOR_FAULT`, `MEM_CORRUPT` |
| `target_rate`, `flow_meas`, `flow_true` | ml/h |
| `pressure_meas`, `pressure_true` | kPa |
| `volume_est`, `volume_true`, `vtbi` | ml (`vtbi` 0 = no limit) |
| `duty` | motor duty commanded this period, 0–1 |
| `flow_seq`, `pressure_seq` | 16-bit frame counter of the last frame received |
| `flow_ok`, `pressure_ok` | 1 if the sensor answered this period |
| `attack` | `NONE`, `SPIKE`, `DRIFT`, `REPLAY`, `FREEZE`, `DROPOUT`, `NOISE`, `TAMPER`: the attack applied to this period's frames |
| `fault` | `OCCLUSION` while a physical line blockage is injected, else `NONE` |
| `anomaly` | flags from the firmware's rule-based monitor (baseline detector), e.g. `ROC_FLOW|SEQ` or `NONE` |

## How the runs are generated

`gen_dataset.py` scripts the real firmware simulator (`ivpump_sim --fast`) with a random but seeded timeline:

- Rate drawn log-uniformly from 5–600 ml/h. In 15 % of runs IDS enforcement is on; 8 % of runs have no events at all.
- Events follow each other with clean gaps: 70 % attacks (7 types, equally likely, random size and duration), 22 % benign operations (rate change, pause/resume, stop/start), 8 % occlusion faults.
- After each attack or fault the script clears any alarm and restarts the pump, as an operator would.

Class balance of the training split, by sample: NONE 72.2 %, REPLAY 7.6 %, DRIFT 7.0 %, NOISE 4.5 %, FREEZE 4.2 %, OCCLUSION 3.0 %, DROPOUT 0.9 %, SPIKE 0.5 %, TAMPER 0.2 %.

## Limitations

- All data is simulated by this repo's plant, sensor-noise and attacker models. It is not recorded from a real pump.
- An attack is labelled from its first sample, even when it is not yet observable (a drift starts at zero bias).
- After a tamper attack is cleared, the pump stays in its `MEM_CORRUPT` alarm until reset, but the label returns to `NONE`.
