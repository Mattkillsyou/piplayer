-- Camera-assisted projection mapping (src/map.js, the Map page, player/player/mapping.py).
-- map_warp: where the picture's four corners land on the projector output and the polygons drawn
-- black over it, as JSON (map.validateWarp); NULL = no warp, the full frame. Sent in the manifest
-- and cached on the Pi. map_calibration: what the Map page needs to rebuild its camera-to-projector
-- mesh later (JSON, opaque to the server). map_supported: the player's report on every sync, 1 = it
-- can warp, 0 = it cannot (Pi 0-3 draw video outside GL), NULL = unknown (an older player).
ALTER TABLE devices ADD COLUMN map_warp TEXT;
ALTER TABLE devices ADD COLUMN map_calibration TEXT;
ALTER TABLE devices ADD COLUMN map_supported INTEGER;
-- A computer (kind 'computer', 0021) plays in a browser: no shader reaches its picture.
UPDATE devices SET map_supported = 0 WHERE kind = 'computer';

-- One Map session per projector, open while expires_at is in the future: the Map page opens and
-- extends it (10 minutes from each start or keepalive) and deletes it on stop. While it is open the
-- player polls GET /api/map/<device_id> and uploads camera frames. rev goes up on every change the
-- Pi must act on; calibrate_seq on every Calibrate. The pi_*, output_* and sequence columns are
-- what the Pi said on its last poll (sequence: the frame kinds one calibration captures, in order);
-- frames lists the JPEGs in R2 at map/<device_id>/<kind>.jpg.
CREATE TABLE IF NOT EXISTS map_sessions (
    device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
    started_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    expires_at TEXT NOT NULL,                            -- datetime('now', '+10 minutes') at start / keepalive
    rev INTEGER NOT NULL DEFAULT 1,
    calibrate_seq INTEGER NOT NULL DEFAULT 0,
    live INTEGER NOT NULL DEFAULT 1,                     -- 1 = the Pi uploads a live frame, at most every 1.5 s and one a poll
    pi_seen_at TEXT,
    pi_state TEXT,
    pi_error TEXT,
    pi_camera TEXT,                                      -- a USB webcam plugged into the Pi, which it maps with: "USB webcam (<name>)"
    output_w INTEGER,
    output_h INTEGER,
    frames TEXT NOT NULL DEFAULT '{}',                   -- {"<kind>": {"seq": n, "at": "<datetime>", "bytes": n}}
    sequence TEXT                                        -- JSON list, e.g. ["grid","white","black","gx0",...,"gy4"]
);

INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '22');
