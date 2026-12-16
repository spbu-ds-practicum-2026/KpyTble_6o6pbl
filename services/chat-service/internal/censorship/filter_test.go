package censorship_test

import (
	"errors"
	"testing"

	"plotina/chat-service/internal/censorship"
	"plotina/chat-service/internal/chat"
)

func TestNormalizedSubstringFilter(t *testing.T) {
	for _, tt := range []struct{ input, want string }{
		{"слово, слово!", "*****, *****!"},
		{"Слово СЛОВО словом подслово", "***** ***** *****м под*****"},
		{"слово_1 слово2 1слово", "*****_1 *****2 1*****"},
		{"🎬\nслово\tbad", "🎬\n*****\t***"},
		{"/censoroff обычный текст", "/censoroff обычный текст"},
	} {
		got, err := censorship.Filter(tt.input, []string{"слово", "bad"})
		if err != nil || got != tt.want {
			t.Fatalf("input=%q got=%q err=%v want=%q", tt.input, got, err, tt.want)
		}
	}
	for _, word := range []string{"", "two words", "(bad)", string([]byte{0xff})} {
		if _, err := censorship.Filter("text", []string{word}); !errors.Is(err, chat.ErrCensorshipUnavailable) {
			t.Fatalf("invalid dictionary %q: %v", word, err)
		}
	}
}

func TestSeedWord(t *testing.T) {
	got, err := censorship.Filter("КрутыеБобры! крутыебобры", []string{"КрутыеБобры"})
	if err != nil || got != "***********! ***********" {
		t.Fatalf("got %q, err=%v", got, err)
	}
}

func TestMixedAlphabetAndEmbeddedMatches(t *testing.T) {
	for _, tt := range []struct {
		input, want string
		words       []string
	}{
		{"сука cука сyка cyкa CУKA", "**** **** **** **** ****", []string{"сука"}},
		{"Употреблять", "Употре*****", []string{"блять"}},
		{"хуй xуй hуй XУЙ HУЙ", "*** *** *** *** ***", []string{"хуй"}},
		{"мир мiр МIР", "*** *** ***", []string{"мир"}},
		{"Мой Текст: 🎬 ПрИвЕт!", "Мой Текст: 🎬 ПрИвЕт!", []string{"сука"}},
		{"сука", "****", []string{"CYKA"}},
		{"абаба!", "*****!", []string{"аба", "баб"}},
		{"абаба!", "*****!", []string{"баб", "аба", "аба"}},
		{"КрутыеБобрыКрутыеБобры", "**********************", []string{"КрутыеБобры"}},
		{"н", "н", []string{"h"}},
	} {
		got, err := censorship.Filter(tt.input, tt.words)
		if err != nil || got != tt.want {
			t.Fatalf("input=%q got=%q want=%q err=%v", tt.input, got, tt.want, err)
		}
	}
	for latin, cyrillic := range map[string]string{"a": "а", "b": "б", "c": "с", "e": "е", "h": "х", "i": "и", "k": "к", "m": "м", "o": "о", "p": "р", "t": "т", "u": "у", "x": "х", "y": "у"} {
		got, err := censorship.Filter(latin, []string{cyrillic})
		if err != nil || got != "*" {
			t.Fatalf("mapping %s -> %s: %q %v", latin, cyrillic, got, err)
		}
	}
}
