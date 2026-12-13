"""Rewrite the script hashes in index.html's Content-Security-Policy after editing an inline script."""
import base64, hashlib, pathlib, re

page = pathlib.Path(__file__).resolve().parent.parent / "site" / "index.html"
html = page.read_text()
hashes = " ".join(
    "'sha256-" + base64.b64encode(hashlib.sha256(body.encode()).digest()).decode() + "'"
    for body in re.findall(r"<script>(.*?)</script>", html, re.S)
)
page.write_text(re.sub(r"script-src [^;]*;", f"script-src {hashes};", html, count=1))
print("script-src", hashes)
