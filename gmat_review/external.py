"""Optional, explicitly configured OCR fallback. Never a source of verified answers."""
import base64
import json
import os
from dataclasses import replace
from http.client import HTTPException
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from . import antigravity
from .db import AppError, dumps
from .draft_data import draft_data, object_value
from .ocr import Recognition


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def read_external(endpoint, content):
    url = urlsplit(endpoint)
    local = url.hostname in ("localhost", "127.0.0.1", "::1")
    if not url.hostname or url.username or url.password or url.fragment or not (
        url.scheme == "https" or (local and url.scheme == "http")
    ):
        raise ValueError("Invalid OCR endpoint")
    headers = {"Content-Type": "application/json"}
    token = os.getenv("GMAT_OCR_TOKEN")
    if token:
        headers["Authorization"] = "Bearer " + token
    request = Request(endpoint, data=dumps({
        "contentBase64": base64.b64encode(content).decode("ascii"),
    }).encode(), headers=headers)
    with build_opener(NoRedirect).open(request, timeout=12) as response:
        payload = response.read(1_048_577)
    if len(payload) > 1_048_576:
        raise ValueError("Oversized OCR response")
    return object_value(json.loads(payload), "OCR").get("data")


def enrich(content: bytes, result: Recognition, *, use_antigravity=False) -> Recognition:
    """Supplement uncertain single-question OCR only. Keep the locally verified evidence."""
    endpoint = os.getenv("GMAT_OCR_URL", "").strip()
    # An external suggestion cannot fill a missing answer key. Keep an already
    # verified question on this machine even if an endpoint is configured.
    if not (endpoint or use_antigravity) or len(result.drafts) != 1 or result.automatic or result.verified_fronts or result.crops:
        return result
    local = result.drafts[0]
    if local["format"] in ("multi", "blanks") or local["front"]["figures"]:
        return result
    try:
        # An explicitly configured legacy endpoint takes precedence. Never send
        # the same image to a second provider after a failed request.
        payload = read_external(endpoint, content) if endpoint else antigravity.transcribe(content)
        raw = object_value(payload, "OCR 结果")
        candidate = draft_data(raw)
    except (AppError, OSError, ValueError, HTTPException, RecursionError):
        return result
    front = candidate["front"]
    if candidate["format"] in ("blanks", "multi"):
        return result
    if not front["stem"] or len(front["options"]) < max(2, len(local["front"]["options"])) or (
        local["front"]["material"] and not front["material"]
    ):
        return result
    crops = {}
    if any(figure["kind"] == "image" for figure in front["figures"]):
        # Accept coordinates on this image only. Never import another source or an asset ID.
        if len(front["figures"]) != 1:
            return result
        crop = raw["front"]["figures"][0].get("crop")
        if not isinstance(crop, dict) or not front["figures"][0]["alt"]:
            return result
        crops[0] = {key: crop.get(key) for key in ("x", "y", "width", "height")}
        crops[0]["alt"] = front["figures"][0]["alt"]
        front["figures"] = []
    answer = dict(local["answer"])
    if not answer["optionId"]:
        guess = candidate["answer"]["suggestedOptionId"] or candidate["answer"]["optionId"]
        if guess in {o["id"] for o in front["options"]}:
            answer["suggestedOptionId"] = guess
    data = {**local, "answer": answer}
    if (local["subject"] or candidate["subject"]) == "DI":
        data["optionCount"] = candidate["optionCount"]
    name = "外部识别" if endpoint else "Antigravity"
    data.update(front=front, expectsFigure=local["expectsFigure"] or candidate["expectsFigure"],
                subject=local["subject"] or candidate["subject"], type=local["type"] or candidate["type"],
                format="single" if candidate["format"] == "single" else local["format"],
                checks=[{"note": f"请对照原图核实{name}补充的题面。", "resolved": False}])
    return replace(result, drafts=[data], crops=crops)
