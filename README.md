# Sowel Recipe: Auto-off timer (Minuterie)

Turns an equipment back off a set time after it was turned on, whatever turned it on: the Sowel UI, a wall button, another recipe.

## Supported equipments

| Type                                           | "On" means                       | Turned off by          |
| ---------------------------------------------- | -------------------------------- | ---------------------- |
| `heater` on a pilot-wire module                | comfort, comfort -1, comfort -2  | mode `eco`             |
| `heater` on a relay                            | comfort (relay OFF)              | eco order (`state` ON) |
| `light_onoff`, `light_dimmable`, `light_color` | `state` ON                       | `state` OFF            |
| `switch`, `water_heater`, `water_valve`        | `state` ON                       | `state` OFF            |

On a pilot-wire module, eco, frost protection and off all count as "off": setting one of them by hand drops the timer. Going from comfort to comfort -1 or -2 does not restart the countdown. The module must report its mode and accept `eco`.

## Slots

| Slot         | Description                                                    |
| ------------ | -------------------------------------------------------------- |
| `zone`       | Zone of the equipments (descendant zones included)             |
| `equipments` | One or more equipments; each one has its own timer             |
| `duration`   | Time after turn-on before turning back off (default `30m`)     |

## Behaviour

- Turned off before the end, by hand or otherwise: the timer is dropped.
- A repeated "on" report while on changes nothing: the countdown runs from the first turn-on.
- Off then on again: a fresh countdown.
- Sowel restart: deadlines are persisted and resumed. An equipment found on at start with no known deadline gets a full countdown; one whose deadline passed while Sowel was down is turned off at once.
- A failed order (equipment offline) is logged in the instance log; there is no retry.

## Development

```bash
npm install
npm test
npm run build
```

Release: bump `version` in `manifest.json` and `package.json`, push a `vX.Y.Z` tag; the release workflow builds and attaches `sowel-recipe-auto-off-X.Y.Z.tar.gz`.
