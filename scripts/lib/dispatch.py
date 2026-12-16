"""Best-effort `repository_dispatch` from Python jobs (sweep, job-to-job events).

Mirrors `src/lib/intake/dispatch.ts`: never raises, short timeout, returns bool, never logs the
token. The target is derived from the resolved `Target`; any `target`/`db` the caller passes in
the payload is stripped. Preview runs never send `data-changed`.
"""

from __future__ import annotations

import logging
import os

import requests

from lib.db_target import Target, emits_data_changed

ENDPOINT = "https://api.github.com/repos/datum-cloud/awesome-alt-clouds/dispatches"
TIMEOUT = 5


def dispatch(event_type: str, payload: dict, target: Target) -> bool:
    try:
        if event_type == "data-changed" and not emits_data_changed(target):
            return True
        token = os.environ.get("GITHUB_DISPATCH_TOKEN")
        if not token:
            logging.warning("dispatch %s: GITHUB_DISPATCH_TOKEN is not set", event_type)
            return False
        rest = {k: v for k, v in payload.items() if k not in ("target", "db")}
        client_payload: dict = {**rest, "target": target.env}
        if target.env == "preview":
            client_payload["db"] = target.db_name
        resp = requests.post(
            ENDPOINT,
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
            },
            json={"event_type": event_type, "client_payload": client_payload},
            timeout=TIMEOUT,
        )
        if resp.status_code != 204:
            logging.warning("dispatch %s: GitHub returned %s", event_type, resp.status_code)
            return False
        return True
    except Exception as exc:  # never raises; the message could echo request details, so type only
        logging.warning("dispatch %s failed: %s", event_type, type(exc).__name__)
        return False
