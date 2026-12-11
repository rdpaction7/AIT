import ipaddress
import re
from urllib.parse import quote, urljoin, urlparse

import httpx
from fastapi import APIRouter, HTTPException, Query, Response

router = APIRouter()

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

URI_ATTR_RE = re.compile(r'URI="([^"]+)"')


def _validate_public_url(raw_url: str) -> str:
    parsed = urlparse(raw_url.strip())
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise HTTPException(status_code=400, detail="Only public HTTP/HTTPS URLs are allowed.")
    host = parsed.hostname.lower().strip("[]")
    if host in ("localhost", "0.0.0.0", "::1", "metadata.google.internal") or host.endswith(
        (".local", ".internal")
    ):
        raise HTTPException(status_code=400, detail="Restricted target host.")
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            raise HTTPException(status_code=400, detail="Restricted target IP.")
    except ValueError:
        pass
    return parsed.geturl()


def _sanitize_referer(raw_referer: str | None) -> str:
    if not raw_referer:
        return ""
    cleaned = re.sub(r"[\r\n]+", "", raw_referer).strip()
    if not cleaned:
        return ""
    return _validate_public_url(cleaned)


def _is_m3u8_url(abs_url: str) -> bool:
    return urlparse(abs_url).path.lower().endswith(".m3u8")


def _build_proxy_path(abs_url: str, referer: str) -> str:
    encoded_url = quote(abs_url, safe="")
    if referer:
        return f"/proxy_m3u8?url={encoded_url}&referer={quote(referer, safe='')}"
    return f"/proxy_m3u8?url={encoded_url}"


@router.get("/proxy_m3u8")
async def proxy_m3u8(
    url: str = Query(..., description="Upstream .m3u8 playlist URL"),
    referer: str | None = Query(default=None, description="Optional upstream Referer header"),
):
    safe_url = _validate_public_url(url)
    safe_referer = _sanitize_referer(referer)

    headers = {
        "User-Agent": BROWSER_UA,
        "Accept": "application/vnd.apple.mpegurl, application/x-mpegurl, text/plain, */*",
    }
    if safe_referer:
        headers["Referer"] = safe_referer
        ref_parsed = urlparse(safe_referer)
        if ref_parsed.scheme and ref_parsed.netloc:
            headers["Origin"] = f"{ref_parsed.scheme}://{ref_parsed.netloc}"

    current_url = safe_url
    async with httpx.AsyncClient(follow_redirects=False, timeout=15.0) as client:
        upstream = None
        for _ in range(6):
            resp = await client.get(current_url, headers=headers)
            if 300 <= resp.status_code < 400 and resp.headers.get("location"):
                next_url = urljoin(current_url, resp.headers["location"])
                current_url = _validate_public_url(next_url)
                continue
            upstream = resp
            break

    if upstream is None:
        raise HTTPException(status_code=502, detail="Too many redirects from upstream playlist.")

    if upstream.status_code >= 400:
        raise HTTPException(
            status_code=502 if upstream.status_code != 403 else 403,
            detail=f"Upstream playlist returned {upstream.status_code}",
        )

    base_url = _validate_public_url(current_url)
    playlist_text = upstream.text

    def rewrite_uri_tag(match: re.Match[str]) -> str:
        abs_uri = urljoin(base_url, match.group(1))
        if _is_m3u8_url(abs_uri):
            return f'URI="{_build_proxy_path(abs_uri, safe_referer)}"'
        return f'URI="{abs_uri}"'

    rewritten_lines: list[str] = []
    for line in playlist_text.splitlines():
        stripped = line.strip()
        if not stripped:
            rewritten_lines.append(line)
            continue

        if stripped.startswith("#"):
            rewritten_lines.append(URI_ATTR_RE.sub(rewrite_uri_tag, line))
            continue

        abs_url = urljoin(base_url, stripped)
        if _is_m3u8_url(abs_url):
            rewritten_lines.append(_build_proxy_path(abs_url, safe_referer))
        else:
            # Media segments (.ts, .m4s, etc.) load directly from upstream CDN
            rewritten_lines.append(abs_url)

    return Response(
        content="\n".join(rewritten_lines),
        media_type="application/vnd.apple.mpegurl",
        headers={
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "public, max-age=120",
        },
    )
