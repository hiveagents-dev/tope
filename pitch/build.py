"""Build the Tope pitch (pitch/Tope-pitch.pdf) from deck.html.

The preprod facts on the "Live on preprod" slide come from preprod.json
(written after the deployment): nothing on that slide is typed by hand.

    python3 pitch/build.py            # needs Playwright + a Chromium/Chrome
"""

import html
import json
import pathlib
import sys

from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
facts_path = HERE / "preprod.json"
facts = json.loads(facts_path.read_text()) if facts_path.exists() else None


def short(h: str, n: int = 10) -> str:
    return h if len(h) <= 2 * n + 1 else f"{h[:n]}…{h[-n:]}"


if facts:
    rows = "".join(
        f"<tr><td>{html.escape(label)}</td><td class='mono'>{html.escape(short(value, 14))}</td></tr>"
        for label, value in facts["identifiers"]
    )
    demo = "".join(
        f"<li><strong>{html.escape(d['what'])}</strong> <span class='mono muted'>{html.escape(short(d['tx'], 8)) if d.get('tx') else 'no transaction'}</span></li>"
        for d in facts["demo"]
    )
    live = f"""
      <div class="two">
        <div>
          <h3>Deployed contracts</h3>
          <table class="ids">{rows}</table>
          <p class="muted small">Full hashes, addresses and explorer links in the README.</p>
        </div>
        <div>
          <h3>Real transactions</h3>
          <ul class="txs">{demo}</ul>
          <p class="small">Dashboard: <span class="mono">{html.escape(facts['dashboard'])}</span></p>
        </div>
      </div>"""
else:
    live = "<p class='muted'>Preprod deployment pending.</p>"

deck = (HERE / "deck.html").read_text().replace("<!--LIVE-->", live)
out_html = HERE / "Tope-pitch.html"
out_html.write_text(deck)

with sync_playwright() as p:
    exe = "/usr/bin/google-chrome" if pathlib.Path("/usr/bin/google-chrome").exists() else None
    browser = p.chromium.launch(executable_path=exe) if exe else p.chromium.launch()
    page = browser.new_page()
    page.goto(out_html.as_uri(), wait_until="networkidle")
    page.pdf(
        path=str(HERE / "Tope-pitch.pdf"),
        width="1280px",
        height="720px",
        print_background=True,
        margin={"top": "0", "right": "0", "bottom": "0", "left": "0"},
    )
    if "--shots" in sys.argv:
        page.set_viewport_size({"width": 1280, "height": 720})
        for i, el in enumerate(page.query_selector_all("section.slide")):
            el.screenshot(path=f"/tmp/pitch-slide-{i + 1:02d}.png")
    browser.close()
out_html.unlink()
print("wrote", HERE / "Tope-pitch.pdf")
