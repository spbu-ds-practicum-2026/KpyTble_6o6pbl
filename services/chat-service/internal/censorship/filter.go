// Package censorship masks dictionary substrings after case folding and
// one-to-one Latin/Cyrillic normalization. Original unmasked runes are preserved.
package censorship

import (
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"plotina/chat-service/internal/chat"
)

func wordRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsNumber(r) || unicode.IsMark(r) || r == '_'
}

func normalize(r rune) rune {
	r = unicode.ToLower(r)
	switch r {
	case 'a':
		return 'а'
	case 'b':
		return 'б'
	case 'c':
		return 'с'
	case 'e':
		return 'е'
	case 'h', 'x':
		return 'х'
	case 'i':
		return 'и'
	case 'k':
		return 'к'
	case 'm':
		return 'м'
	case 'o':
		return 'о'
	case 'p':
		return 'р'
	case 't':
		return 'т'
	case 'u', 'y':
		return 'у'
	default:
		return r
	}
}

type node struct {
	children map[rune]*node
	terminal bool
}

func Filter(text string, words []string) (string, error) {
	if !utf8.ValidString(text) {
		return "", fmt.Errorf("%w: invalid text encoding", chat.ErrCensorshipUnavailable)
	}
	root := &node{}
	for _, word := range words {
		if word == "" || !utf8.ValidString(word) {
			return "", fmt.Errorf("%w: invalid dictionary entry", chat.ErrCensorshipUnavailable)
		}
		current := root
		for _, r := range word {
			if !wordRune(r) {
				return "", fmt.Errorf("%w: dictionary entries must be single words", chat.ErrCensorshipUnavailable)
			}
			if current.children == nil {
				current.children = make(map[rune]*node)
			}
			r = normalize(r)
			if current.children[r] == nil {
				current.children[r] = &node{}
			}
			current = current.children[r]
		}
		current.terminal = true
	}
	original := []rune(text)
	normalized := make([]rune, len(original))
	for i, r := range original {
		normalized[i] = normalize(r)
	}
	// Record intervals so overlapping matches mask their union, independent of
	// dictionary order, without changing offsets for multi-byte characters.
	coverage := make([]int, len(original)+1)
	for start := range normalized {
		current := root
		end := -1
		for i := start; i < len(normalized); i++ {
			current = current.children[normalized[i]]
			if current == nil {
				break
			}
			if current.terminal {
				end = i + 1
			}
		}
		if end != -1 {
			coverage[start]++
			coverage[end]--
		}
	}
	var result strings.Builder
	active := 0
	for i, r := range original {
		active += coverage[i]
		if active > 0 {
			result.WriteByte('*')
		} else {
			result.WriteRune(r)
		}
	}
	return result.String(), nil
}
