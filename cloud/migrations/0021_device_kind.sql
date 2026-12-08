-- What a devices row is: 'pi', a Raspberry Pi player, as every row has been until now and as the SD
-- flasher, enrollment and the Devices page's add form still make them; or 'computer', a computer
-- that plays the loop in a browser or in the desktop app, made by POST /play/register
-- (src/pages/play.js). A computer has no camera, no projector control and no tunnel, and the
-- device API and the Devices page decide what it may do by this column alone, never by what the
-- device reports about itself. Written only when a device registers (src/api.js registerDevice).
-- A column with a default: the worker from before this keeps working on it until the new one is
-- deployed, and every row it makes is a Pi.
ALTER TABLE devices ADD COLUMN kind TEXT NOT NULL DEFAULT 'pi' CHECK (kind IN ('pi','computer'));

INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '21');
