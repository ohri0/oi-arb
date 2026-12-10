"""レポートの Markdown を、印刷用の HTML にする（このレポートで使う書き方だけに対応）。python3 -I md2html.py in.md out.html"""
import sys, re, html
src = open(sys.argv[1], encoding="utf-8").read().splitlines()
def inline(t):
    t = html.escape(t, quote=False)
    t = re.sub(r"`([^`]+)`", lambda mm: f'<code class="{"long" if len(mm.group(1)) > 40 else "short"}">{mm.group(1)}</code>', t)
    t = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", t)
    return t
out = []; i = 0; in_ids = False
def close_lists(stack):
    while stack: out.append(f"</li></{stack.pop()}>")
while i < len(src):
    line = src[i]
    if not line.strip(): i += 1; continue
    if line.startswith("# "): out.append(f"<h1>{inline(line[2:])}</h1>"); i += 1; continue
    if line.startswith("## "):
        t = line[3:]
        if t.startswith("実行ログの識別子の一覧"): in_ids = True; out.append('<section class="ids">')
        out.append(f"<h2>{inline(t)}</h2>"); i += 1; continue
    m = re.match(r"!\[([^\]]*)\]\(([^)]+)\)\s*$", line)
    if m: out.append(f'<figure><img src="{m.group(2)}" alt="{html.escape(m.group(1))}"></figure>'); i += 1; continue
    if line.startswith("|"):
        rows = []
        while i < len(src) and src[i].startswith("|"): rows.append(src[i]); i += 1
        cells = lambda r: [c.strip() for c in r.strip().strip("|").split("|")]
        head = cells(rows[0]); align = ["right" if c.strip().endswith(":") else "left" for c in cells(rows[1])]
        wide = any(len(c) > 80 for r in rows for c in cells(r))
        h = f'<table class="{"wide" if wide else ""}"><thead><tr>' + "".join(f'<th style="text-align:{a}">{inline(c)}</th>' for c, a in zip(head, align)) + "</tr></thead><tbody>"
        for r in rows[2:]: h += "<tr>" + "".join(f'<td style="text-align:{a}">{inline(c)}</td>' for c, a in zip(cells(r), align)) + "</tr>"
        out.append(h + "</tbody></table>"); continue
    if re.match(r"\s*(- |\d+\. )", line):
        stack = []; levels = []
        while i < len(src) and re.match(r"\s*(- |\d+\. )", src[i]):
            l = src[i]; ind = (len(l) - len(l.lstrip())) // 2
            kind = "ol" if re.match(r"\s*\d+\. ", l) else "ul"
            text = re.sub(r"^\s*(- |\d+\. )", "", l)
            if ind + 1 > len(stack):
                out.append(f"<{kind}><li>"); stack.append(kind)
            else:
                while len(stack) > ind + 1: out.append(f"</li></{stack.pop()}>")
                out.append("</li><li>")
            out.append(inline(text)); i += 1
        close_lists(stack); continue
    cls = ' class="sub"' if re.match(r"^\*\*[^*]+\*\*", line) else ""
    out.append(f"<p{cls}>{inline(line)}</p>"); i += 1
if in_ids: out.append("</section>")
css = """
@page { size: A4; margin: 15mm 15mm 16mm 15mm; }
:root { --ink:#111; --ink2:#4a4a46; --rule:#d9d8d2; --code:#f3f2ee; --accent:#2a78d6; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { font-family: "Hiragino Sans", "Hiragino Kaku Gothic ProN", sans-serif; font-size: 9.6pt; line-height: 1.72; color: var(--ink); background:#fff; margin:0; }
h1 { font-size: 15.5pt; line-height: 1.4; margin: 0 0 6pt; letter-spacing: .01em; }
h2 { font-size: 12pt; margin: 15pt 0 5pt; padding-bottom: 2pt; border-bottom: 1.2pt solid var(--ink); break-after: avoid; }
p { margin: 0 0 6pt; text-align: justify; }
p.sub { margin-top: 8pt; break-after: avoid; }
h1 + p { color: var(--ink2); font-size: 9pt; border-bottom: .6pt solid var(--rule); padding-bottom: 6pt; margin-bottom: 4pt; }
ul, ol { margin: 0 0 6pt; padding-left: 1.4em; }
li { margin: 0 0 3pt; }
code { font-family: "SF Mono", Menlo, monospace; font-size: 8.4pt; background: var(--code); padding: 0 2pt; border-radius: 2pt; }
code.short { white-space: nowrap; }
code.long { overflow-wrap: anywhere; }
strong { font-weight: 700; }
table { border-collapse: collapse; width: 100%; margin: 4pt 0 8pt; font-size: 8.8pt; break-inside: avoid; }
th, td { border-bottom: .6pt solid var(--rule); padding: 3pt 5pt; vertical-align: top; }
th { border-bottom: 1pt solid var(--ink2); font-weight: 700; white-space: nowrap; }
table.wide { font-size: 7.6pt; line-height: 1.5; }
table.wide code { font-size: 7pt; }
table.wide { break-inside: auto; }
tr { break-inside: avoid; }
thead { display: table-header-group; }
table td:first-child { white-space: nowrap; }
figure { margin: 6pt 0 10pt; break-inside: avoid; }
figure img { width: 90%; display: block; margin: 0 auto; }
section.ids { font-size: 7.8pt; line-height: 1.55; }
section.ids h2 { font-size: 11pt; }
section.ids code { font-size: 7.2pt; }
"""
title = re.sub(r"<[^>]+>", "", out[0]) if out and out[0].startswith("<h1>") else "report"
doc = f'<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>{title}</title><style>{css}</style></head><body>' + "\n".join(out) + "</body></html>"
open(sys.argv[2], "w", encoding="utf-8").write(doc)
print("ok", len(doc))
