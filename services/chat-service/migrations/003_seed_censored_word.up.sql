INSERT INTO chat_censored_words (word)
VALUES ('КрутыеБобры')
ON CONFLICT (word) DO NOTHING;
