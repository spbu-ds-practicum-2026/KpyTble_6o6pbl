ALTER TABLE chat_messages ADD COLUMN display_name TEXT;
-- Historical names were not recorded. Do not invent them or consult another DB.
UPDATE chat_messages SET display_name = participant_id;
ALTER TABLE chat_messages ALTER COLUMN display_name SET NOT NULL;

CREATE TABLE chat_censored_words (
    word TEXT PRIMARY KEY CHECK (btrim(word) <> '')
);
-- The dictionary is intentionally empty until maintained by the project team.
-- The per-room censorship flag belongs exclusively to Room Service.
