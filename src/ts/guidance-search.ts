type SourceLine = { line: number; text: string; words: string[] };
type Section = { path: string; line: number; headings: string[]; lines: SourceLine[] };

function words(text: string) {
  return (
    text
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .replace(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2")
      .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  ).map(stem);
}

// Blank hidden text in place so every offset still refers to the served Markdown.
function visibleLines(markdown: string) {
  return markdown
    .replace(/^---\r?\n[\s\S]*?\n---(?=\r?\n|$)|<!--[\s\S]*?-->/g, (block) =>
      block.replace(/[^\n]/g, " "),
    )
    .split(/\r?\n/);
}

export function parseSections(path: string, markdown: string) {
  const sections: Section[] = [];
  const stack: string[] = [];
  let fence: RegExp | undefined;
  visibleLines(markdown).forEach((raw, index) => {
    const line = index + 1;
    const text = raw.trim();
    if (!text || (fence && text.startsWith("#"))) return;
    if (fence?.test(text)) {
      fence = undefined;
      return;
    }
    const opening = !fence && /^(`{3,}|~{3,})/.exec(text);
    if (opening) {
      fence = new RegExp(`^${opening[1][0]}{${opening[1].length},}$`);
      return;
    }
    const heading = !fence && /^(#{1,6})\s+(.+)/.exec(text);
    if (heading) {
      stack.length = heading[1].length;
      stack[stack.length - 1] = heading[2].replace(/\s+#+$/, "");
      sections.push({ path, line, headings: stack.filter(Boolean), lines: [] });
    }
    sections.at(-1)?.lines.push({ line, text, words: words(text) });
  });
  return sections;
}

function stem(word: string) {
  // Fold common plurals and verb/noun pairs such as allocate and allocation.
  return word
    .replace(/^(.{3,})ies$/, "$1y")
    .replace(/^(.{3,}[^siu])s$/, "$1")
    .replace(/^(.{4,}t)(?:ion|e|ed|ing)$/, "$1");
}

function proximity(tokens: string[], terms: string[]) {
  let bonus = 0;
  let previous = -1;
  let position = -1;
  for (const [i, token] of tokens.entries()) {
    const term = terms.findIndex((t) => matches(token, t));
    if (term < 0) continue;
    if (previous >= 0 && term === previous + 1) bonus += 1 / (i - position);
    previous = term;
    position = i;
  }
  return bonus;
}

function matches(token: string, term: string) {
  return token === term || (term.length >= 3 && token.startsWith(term));
}

function bestLine(section: Section, terms: string[]) {
  let best = section.lines[0];
  let score = -1;
  let phrase = 0;
  for (const line of section.lines) {
    const coverage = terms.filter((t) => line.words.some((w) => matches(w, t))).length;
    const near = proximity(line.words, terms);
    phrase = Math.max(phrase, near);
    const weight = coverage + near / (1 + near);
    if (weight > score) {
      best = line;
      score = weight;
    }
  }
  return { best, phrase };
}

function snippet(text: string, terms: string[]) {
  const chars = Array.from(text);
  if (chars.length <= 200) return text;
  const hit = Array.from(text.matchAll(/\S+/g)).find((m) =>
    words(m[0]).some((w) => terms.some((t) => matches(w, t))),
  );
  const start = Math.max(0, Array.from(text.slice(0, hit?.index ?? 0)).length - 50);
  return chars.slice(start, start + 200).join("");
}

export function buildSearch(sections: Section[]) {
  const postings = new Map<string, Map<Section, number>>();
  const lengths = new Map<Section, number>();
  for (const section of sections) {
    let length = 0;
    for (const line of section.lines) {
      length += line.words.length;
      for (const word of line.words) {
        const entries = postings.get(word) ?? new Map<Section, number>();
        entries.set(section, (entries.get(section) ?? 0) + (line.line === section.line ? 3 : 1));
        postings.set(word, entries);
      }
    }
    lengths.set(section, length);
  }
  const average = Array.from(lengths.values()).reduce((a, b) => a + b, 0) / sections.length || 1;

  function frequencies(term: string) {
    const counts = new Map<Section, number>();
    for (const [word, entries] of postings) {
      if (!matches(word, term)) continue;
      for (const [section, count] of entries)
        counts.set(section, (counts.get(section) ?? 0) + count);
    }
    return counts;
  }

  return (query: string, limit = 5) => {
    const terms = [...new Set(words(query))];
    const scores = new Map<Section, { coverage: number; rank: number }>();
    for (const term of terms) {
      const counts = frequencies(term);
      const idf = Math.log((sections.length + 1) / (counts.size + 0.5));
      for (const [section, tf] of counts) {
        const score = scores.get(section) ?? { coverage: 0, rank: 0 };
        // BM25 with k1 = 1.2 and b = 0.75.
        const norm = 0.25 + (0.75 * (lengths.get(section) ?? 0)) / average;
        score.rank += (idf * tf * 2.2) / (tf + 1.2 * norm);
        score.coverage++;
        scores.set(section, score);
      }
    }
    return Array.from(scores, ([section, score]) => {
      const { best, phrase } = bestLine(section, terms);
      return { section, best, coverage: score.coverage, rank: score.rank + phrase };
    })
      .sort(
        (a, b) =>
          b.coverage - a.coverage ||
          b.rank - a.rank ||
          (a.section.path < b.section.path
            ? -1
            : a.section.path > b.section.path
              ? 1
              : a.best.line - b.best.line),
      )
      .slice(0, limit)
      .map(({ section, best }) => ({
        path: section.path,
        line: best.line,
        headings: section.headings,
        snippet: snippet(best.text, terms),
      }));
  };
}
