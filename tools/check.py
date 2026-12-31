#!/usr/bin/env python3
"""Consistency checks for the library. Run from anywhere: python tools/check.py [--verbose]

Errors (exit 1): redaction placeholders, EN/RU file, heading or code block mismatch,
broken relative links, unparsable YAML/JSON.
Warnings: numbers or inline code that differ between editions (review by hand).
YAML needs PyYAML (pip install pyyaml); without it that check is reported as skipped.
"""
import collections
import json
import re
import sys
from pathlib import Path
from urllib.parse import unquote

try:
    import yaml
except ImportError:
    yaml = None

ROOT = Path(__file__).resolve().parent.parent
EN = ROOT / "english" / "devops-sre-library"
RU = ROOT / "russian" / "devops-sre-library"
PLACEHOLDER = re.compile(r"<(PRC|EMAIL|PHONE|PERSON|IBAN|SSN|CARD|LOCATION)(_\d+)?>")
FENCE = re.compile(r"^\s*(?:>\s?)*\s*(`{3,}|~{3,})\s*([\w+-]*)")

errors, warnings = [], []


def split(text):
    """Return (prose_lines, [(lang, body)]). Handles blockquoted (callout) fences."""
    prose, blocks, fence, lang, body, quote = [], [], None, "", [], 0
    for line in text.splitlines():
        match = FENCE.match(line)
        if fence is None and match:
            fence, lang, body = match.group(1), match.group(2).lower(), []
            quote = line[: match.start(1)].count(">")
        elif fence is not None and match and match.group(1).startswith(fence) and not match.group(2):
            blocks.append((lang, "\n".join(body)))
            fence = None
        elif fence is not None:
            for _ in range(quote):
                line = re.sub(r"^\s*>\s?", "", line, count=1)
            body.append(line)
        else:
            prose.append(line)
    if fence is not None:
        errors.append("unclosed code fence")
    return prose, blocks


def numbers(text):
    """Multiset of numbers, ignoring thousands separators and decimal comma."""
    text = re.sub(r"(?<![\w.,])[1-9]\d{0,2}(?:[,\u00a0\u202f ]\d{3})+(?!\d)",
                  lambda m: re.sub(r"\D", "", m.group()), text)
    return collections.Counter(n.replace(",", ".") for n in re.findall(r"\d+(?:[.,]\d+)?", text))


def slug(heading):
    heading = re.sub(r"[`*_]|\[|\]\([^)]*\)", "", heading.strip().lower())
    return re.sub(r"[^\w\- ]|[\u00b2\u00b3\u00b9]", "", heading).replace(" ", "-")


def check_links(path, prose):
    anchors = {slug(l.lstrip("#")) for l in prose if l.startswith("#")}
    for line in prose:
        line = re.sub(r"`[^`]*`", "", line)
        for target in re.findall(r"\]\(([^)\s]+)\)", line):
            if re.match(r"[a-z]+:", target):
                continue
            file_part, _, anchor = unquote(target).partition("#")
            if file_part and not (path.parent / file_part).exists():
                errors.append(f"{path.relative_to(ROOT)}: broken link {target}")
            elif not file_part and anchor and slug(anchor) not in anchors and anchor not in anchors:
                errors.append(f"{path.relative_to(ROOT)}: broken anchor #{anchor}")


def parse_json(body):
    """Accept whole documents and fragments ('"a": 1'); skip HTTP examples and elisions."""
    if re.search(r"\.\.\.|//|\u2026", body) or re.match(r"\s*(GET|POST|PUT|PATCH|DELETE|HTTP)\b", body):
        return
    try:
        json.loads(body)
    except ValueError:
        json.loads("{" + body.strip().rstrip(",") + "}")


def check_blocks(path, blocks):
    for index, (lang, body) in enumerate(blocks, 1):
        try:
            if lang in ("yaml", "yml") and yaml and "{{" not in body:
                body = re.sub(r"(?m)^\s*(\.\.\.|\u2026)\s*(#.*)?$", "", body)
                list(yaml.compose_all(body, Loader=yaml.SafeLoader))
            elif lang == "json":
                parse_json(body)
        except Exception as error:  # parser errors of two libraries
            first = str(error).replace("\n", " ")[:160]
            errors.append(f"{path.relative_to(ROOT)}: {lang} block {index}: {first}")


def main():
    verbose = "--verbose" in sys.argv
    en_files = {p.relative_to(EN) for p in EN.rglob("*.md")}
    ru_files = {p.relative_to(RU) for p in RU.rglob("*.md")}
    for name in sorted(en_files ^ ru_files):
        errors.append(f"only in one edition: {name}")
    for name in sorted(en_files & ru_files):
        if name.name == "AGENTS.md":
            continue
        parsed = []
        for root in (EN, RU):
            path = root / name
            text = path.read_text(encoding="utf-8-sig")
            for number, line in enumerate(text.splitlines(), 1):
                if PLACEHOLDER.search(line):
                    errors.append(f"{path.relative_to(ROOT)}:{number}: placeholder: {line.strip()[:100]}")
            before = len(errors)
            prose, blocks = split(text)
            errors[before:] = [f"{path.relative_to(ROOT)}: {e}" for e in errors[before:]]
            check_links(path, prose)
            check_blocks(path, blocks)
            parsed.append((prose, blocks))
        (en_prose, en_blocks), (ru_prose, ru_blocks) = parsed
        levels = [[len(l) - len(l.lstrip("#")) for l in p if l.startswith("#")] for p in (en_prose, ru_prose)]
        if levels[0] != levels[1]:
            errors.append(f"{name}: heading structure differs ({len(levels[0])} EN, {len(levels[1])} RU)")
        if [b[0] for b in en_blocks] != [b[0] for b in ru_blocks]:
            errors.append(f"{name}: code blocks differ ({len(en_blocks)} EN, {len(ru_blocks)} RU)")
        else:
            for index, ((_, a), (_, b)) in enumerate(zip(en_blocks, ru_blocks), 1):
                if numbers(a) != numbers(b):
                    warnings.append(f"{name}: numbers differ in code block {index}: "
                                    f"EN {dict(numbers(a) - numbers(b))} RU {dict(numbers(b) - numbers(a))}")
        a, b = numbers("\n".join(en_prose)), numbers("\n".join(ru_prose))
        if a != b:
            warnings.append(f"{name}: prose numbers differ: EN {dict(a - b)} RU {dict(b - a)}")
        spans = [set(re.findall(r"`([^`\n]+)`", "\n".join(p))) for p in (en_prose, ru_prose)]
        ascii_only = [{s for s in side if s.isascii()} for side in spans]
        if ascii_only[0] != ascii_only[1]:
            warnings.append(f"{name}: inline code differs: EN {sorted(ascii_only[0] - ascii_only[1])[:8]} "
                            f"RU {sorted(ascii_only[1] - ascii_only[0])[:8]}")
    for line in errors:
        print("ERROR", line)
    if verbose:
        for line in warnings:
            print("WARN ", line)
    if not yaml:
        print("SKIPPED yaml check: PyYAML not installed")
    print(f"{len(en_files)} files per edition, {len(errors)} errors, {len(warnings)} warnings")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
