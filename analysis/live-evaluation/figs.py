"""レポートの図 3 枚（SVG）。python3 -I figs.py <live-final dir> <出力 dir>"""
import json, sys, pathlib
src = pathlib.Path(sys.argv[1]); out = pathlib.Path(sys.argv[2])
SURF, T1, T2, GRID = "#fcfcfb", "#0b0b0b", "#52514e", "#e4e3de"
OI, ATK, MUTE = "#2a78d6", "#eb6834", "#b4b3ad"
FONT = "Hiragino Sans, Hiragino Kaku Gothic ProN, sans-serif"
def svg(w, h, body, title, sub):
    oy = (w - h) / 2  # 正方形の真ん中に置く（PNG にするとき中央で切り出す）
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{w}" viewBox="0 0 {w} {w}" font-family="{FONT}">'
            f'<rect width="{w}" height="{w}" fill="{SURF}"/><!--H={h}--><g transform="translate(0 {oy})">'
            f'<text x="24" y="34" font-size="19" font-weight="700" fill="{T1}">{title}</text>'
            f'<text x="24" y="58" font-size="13" fill="{T2}">{sub}</text>{body}</g></svg>')
def bar(x, y0, y1, w, color):  # 縦棒。データ側の端だけ丸める
    top, bot = min(y0, y1), max(y0, y1); h = max(bot - top, 1); r = min(4, w / 2, h)
    up = y1 < y0
    if up:
        d = f"M{x},{bot} V{top+r} Q{x},{top} {x+r},{top} H{x+w-r} Q{x+w},{top} {x+w},{top+r} V{bot} Z"
    else:
        d = f"M{x},{top} V{bot-r} Q{x},{bot} {x+r},{bot} H{x+w-r} Q{x+w},{bot} {x+w},{bot-r} V{top} Z"
    return f'<path d="{d}" fill="{color}"/>'
def hbar(x0, y, x1, h, color):
    r = min(4, h / 2, x1 - x0)
    return f'<path d="M{x0},{y} H{x1-r} Q{x1},{y} {x1},{y+r} V{y+h-r} Q{x1},{y+h} {x1-r},{y+h} H{x0} Z" fill="{color}"/>'

# 図 1：エポックごとの oi のもうけ
R = json.load(open(src / "final1.json")); W, H = 960, 420; L, Rr, Tp, B = 70, 24, 96, 360
lo, hi = -1000, 9000; sy = lambda v: B - (v - lo) / (hi - lo) * (B - Tp)
bw = (W - L - Rr) / 60; body = ""
for v in range(0, 9001, 2000):
    body += f'<line x1="{L}" x2="{W-Rr}" y1="{sy(v):.1f}" y2="{sy(v):.1f}" stroke="{GRID}" stroke-width="1"/><text x="{L-8}" y="{sy(v)+4:.1f}" font-size="12" fill="{T2}" text-anchor="end">{v:,}</text>'
for r in R:
    x = L + (r["s"] - 1) * bw + 1; c = OI if r["alpha"] >= 1000 else MUTE
    body += bar(x, sy(0), sy(r["alpha"]), bw - 2, c)
    if r["s"] in (28, 16, 24, 10, 47, 35, 54):
        body += f'<text x="{x+bw/2-1:.1f}" y="{sy(r["alpha"])-6:.1f}" font-size="12" fill="{T1}" text-anchor="middle">E{r["s"]}</text>'
body += f'<line x1="{L}" x2="{W-Rr}" y1="{sy(0):.1f}" y2="{sy(0):.1f}" stroke="{T2}" stroke-width="1"/>'
for s in (1, 10, 20, 30, 40, 50, 60):
    body += f'<text x="{L+(s-0.5)*bw:.1f}" y="{B+20}" font-size="12" fill="{T2}" text-anchor="middle">E{s}</text>'
body += f'<text x="{L-50}" y="{Tp-12}" font-size="12" fill="{T2}">ドル</text>'
body += (f'<rect x="{W-400}" y="{Tp+4}" width="12" height="12" rx="2" fill="{OI}"/><text x="{W-382}" y="{Tp+15}" font-size="13" fill="{T1}">超過損益 1,000 ドル以上の 16 本（計 +49.4k）</text>'
         f'<rect x="{W-400}" y="{Tp+26}" width="12" height="12" rx="2" fill="{MUTE}"/><text x="{W-382}" y="{Tp+37}" font-size="13" fill="{T1}">残り 44 本（±300 ドル未満の 40 本は計 +0.5k）</text>')
body += f'<text x="24" y="{H-16}" font-size="12" fill="{T2}">P は総合成績タブの P (USDC)、noop は何もしない参照エージェント。E54 は新しいプールの掃除の回で、得点は 1 週間で最高の 81.5（2 位）。</text>'
(out / "fig1-epoch-alpha.svg").write_text(svg(W, H, body, "図 1　oi の超過損益は 16 本のエポックに集まった", "本番 60 エポック、エポックごとの超過損益 P(oi, s) − P(noop, s)（ドル）"))

# 図 2：oi が最も稼いだ 6 本で、公式の P（noop との差）を oi と ActiveTK で比べる
F = json.load(open(src / "fig2p.json")); W, H = 960, 440; L, Rr, Tp, B = 70, 24, 96, 330
hi = 30000; sy = lambda v: B - v / hi * (B - Tp); gw = (W - L - Rr) / len(F); body = ""
for v in range(0, 30001, 10000):
    body += f'<line x1="{L}" x2="{W-Rr}" y1="{sy(v):.1f}" y2="{sy(v):.1f}" stroke="{GRID}"/><text x="{L-8}" y="{sy(v)+4:.1f}" font-size="12" fill="{T2}" text-anchor="end">{v:,}</text>'
for i, f in enumerate(F):
    x = L + i * gw + gw * 0.18; w = gw * 0.3
    body += bar(x, sy(0), sy(f["oi"]), w, OI) + bar(x + w + 2, sy(0), sy(f["atk"]), w, ATK)
    body += f'<text x="{x+w/2:.1f}" y="{sy(f["oi"])-6:.1f}" font-size="11" fill="{T1}" text-anchor="middle">{f["oi"]/1000:.1f}k</text>'
    body += f'<text x="{x+w*1.5+2:.1f}" y="{sy(f["atk"])-6:.1f}" font-size="11" fill="{T1}" text-anchor="middle">{f["atk"]/1000:.1f}k</text>'
    cx = L + i * gw + gw / 2
    body += f'<text x="{cx:.1f}" y="{B+20}" font-size="13" fill="{T1}" text-anchor="middle">E{f["s"]}</text>'
    body += f'<text x="{cx:.1f}" y="{B+38}" font-size="11" fill="{T2}" text-anchor="middle">取引 {f["oi_n"]} 対 {f["atk_n"]} 件</text>'
    body += f'<text x="{cx:.1f}" y="{B+56}" font-size="11" fill="{T2}" text-anchor="middle">チップ {f["oi_tip"]:,.0f} 対 {f["atk_tip"]:,.0f}</text>'
body += f'<line x1="{L}" x2="{W-Rr}" y1="{sy(0):.1f}" y2="{sy(0):.1f}" stroke="{T2}"/>'
body += f'<text x="{L-50}" y="{Tp-12}" font-size="12" fill="{T2}">ドル</text>'
body += (f'<rect x="{W-300}" y="{Tp-8}" width="12" height="12" rx="2" fill="{OI}"/><text x="{W-282}" y="{Tp+3}" font-size="13" fill="{T1}">oi</text>'
         f'<rect x="{W-240}" y="{Tp-8}" width="12" height="12" rx="2" fill="{ATK}"/><text x="{W-222}" y="{Tp+3}" font-size="13" fill="{T1}">ActiveTK（1 位）</text>')
so = sum(f["oi"] for f in F); sa = sum(f["atk"] for f in F); to = sum(f["oi_tip"] for f in F); ta = sum(f["atk_tip"] for f in F)
no = sum(f["oi_n"] for f in F); na = sum(f["atk_n"] for f in F)
body += f'<text x="24" y="{H-16}" font-size="12" fill="{T2}">6 本の合計：oi +{so/1000:.1f}k（取引 {no} 件・チップ {to:,.0f} ドル）、ActiveTK +{sa/1000:.1f}k（{na:,} 件・{ta:,.0f} ドル）。P そのものの合計の比は 2.3 倍。</text>'
(out / "fig2-same-window.svg").write_text(svg(W, H, body, f"図 3　oi が最も稼いだ 6 本で、1 位の超過損益は {sa/so:.1f} 倍、チップはより少なかった", "エポックごとの超過損益（P (USDC) から noop の P を引いた値）。下の数字は、そのエポックの取引数とチップ（ドル）。左が oi、右が ActiveTK"))

# 図 2（ファイル名は fig3-what-if）：同じ順位に届くのに要る、最小の上乗せ（荒れの小さい 30 本と大きい 30 本）
M = json.load(open(src / "final10.json")); W, H = 960, 500; L, Rr, Tp = 150, 40, 120
LOWC, HIGHC = "#2a78d6", "#1baf7a"
xmax = 90000; sx = lambda v: L + v / xmax * (W - L - Rr); body = ""
for v in range(0, 90001, 10000):
    body += f'<line x1="{sx(v):.1f}" x2="{sx(v):.1f}" y1="{Tp-6}" y2="{Tp+3*92-10}" stroke="{GRID}"/><text x="{sx(v):.1f}" y="{Tp+3*92+10}" font-size="12" fill="{T2}" text-anchor="middle">{v//1000}k</text>'
for i, tgt in enumerate(["5", "4", "3"]):
    lo, hi = M[tgt][0] * 30, M[tgt][1] * 30; y = Tp + i * 92
    body += f'<text x="{L-14}" y="{y+40}" font-size="14" font-weight="700" fill="{T1}" text-anchor="end">{tgt} 位に届く</text>'
    body += hbar(sx(0), y + 6, sx(lo), 26, LOWC) + f'<text x="{sx(lo)+8:.1f}" y="{y+24}" font-size="13" fill="{T1}">+{lo/1000:.1f}k ドル（1 本 {M[tgt][0]:,.0f}）</text>'
    body += hbar(sx(0), y + 38, sx(hi), 26, HIGHC) + f'<text x="{sx(hi)+8:.1f}" y="{y+56}" font-size="13" fill="{T1}">+{hi/1000:.1f}k ドル（1 本 {M[tgt][1]:,.0f}）・{hi/lo:.1f} 倍</text>'
body += f'<text x="{L-14}" y="{Tp+3*92+10}" font-size="12" fill="{T2}" text-anchor="end">ドル</text>'
body += (f'<rect x="{W-420}" y="{Tp-44}" width="12" height="12" rx="2" fill="{LOWC}"/><text x="{W-402}" y="{Tp-33}" font-size="13" fill="{T1}">荒れの小さい 30 本に足す</text>'
         f'<rect x="{W-230}" y="{Tp-44}" width="12" height="12" rx="2" fill="{HIGHC}"/><text x="{W-212}" y="{Tp-33}" font-size="13" fill="{T1}">荒れの大きい 30 本に足す</text>')
body += f'<text x="24" y="{H-36}" font-size="12" fill="{T2}">各 30 本に同じ額を足し、全 55 体の平均・標準偏差・得点・順位を計算し直して求めた最小の合計（同じ計算で公式の 53.01 を再現）。荒れ＝全員の損益の散らばり σ。</text>'
body += f'<text x="24" y="{H-16}" font-size="12" fill="{T2}">参考：失敗した高い入札と清算のチップ（+2.6k ドル）や、revert のチップ全部（+5.5k ドル）を浮かせても 53.21・53.67 で 6 位のまま。</text>'
(out / "fig3-what-if.svg").write_text(svg(W, H, body, "図 2　同じ順位に届く上乗せは、荒れの小さい回なら約 4 分の 1 で足りた", "oi の超過損益に上乗せがあったとして、その順位に届く最小の合計（ドル）"))
print("ok")
