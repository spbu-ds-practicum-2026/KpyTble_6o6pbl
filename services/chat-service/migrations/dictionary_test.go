package migrations_test

import (
	"os"
	"strings"
	"testing"

	"plotina/chat-service/internal/censorship"
)

func TestRussianSeedDictionary(t *testing.T) {
	sql, err := os.ReadFile("004_russian_dictionary.up.sql")
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(string(sql), "$dictionary$")
	if len(parts) != 3 {
		t.Fatal("missing dictionary literal")
	}
	// Match PostgreSQL's explicit btrim character set, not Go TrimSpace:
	// btrim(text) alone only removes spaces and left empty dictionary rows.
	if !strings.Contains(parts[2], ", E' \\t\\r\\n'), E'\\n')) AS word") {
		t.Fatal("SQL must trim line endings before splitting dictionary rows")
	}
	words := strings.Split(strings.Trim(parts[1], " \t\r\n"), "\n")
	seen := make(map[string]bool)
	for _, word := range words {
		if strings.TrimSpace(word) == "" {
			t.Fatal("empty dictionary row")
		}
		if seen[word] {
			t.Fatalf("duplicate seed %q", word)
		}
		seen[word] = true
	}
	for _, word := range append([]string(nil), words...) {
		variant := strings.ReplaceAll(word, "ё", "е")
		if !seen[variant] {
			seen[variant] = true
			words = append(words, variant)
		}
	}
	t.Logf("dictionary: %d entries including ё/е variants", len(words))
	for _, input := range []string{"блять", "сука", "хуй", "пиздец", "ЕБАТЬ", "ДОЛБОЕБ", "заебись", "ХУЁВО", "CУKA", "hуй"} {
		got, err := censorship.Filter(input, words)
		if err != nil || got != strings.Repeat("*", len([]rune(input))) {
			t.Errorf("%q: got %q err=%v", input, got, err)
		}
	}
	for _, input := range []string{"рубля", "находка", "сукно", "перебить", "требуется", "Привет, хороший фильм!"} {
		got, err := censorship.Filter(input, words)
		if err != nil || got != input {
			t.Errorf("ordinary text %q: got %q err=%v", input, got, err)
		}
	}
}
