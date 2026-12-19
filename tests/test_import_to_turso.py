import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import import_to_turso as imp
from lib.clouds_repo import get_cloud, list_clouds
from lib.db import apply_migrations, connect
from lib.profiles_repo import get_profile
from lib.submissions_repo import list_submissions
from lib.watchlist_repo import list_watchlist

MIGRATIONS = Path(__file__).resolve().parent.parent / "db" / "migrations"
FIXTURES = Path(__file__).resolve().parent / "fixtures" / "turso"
IMPORT = FIXTURES / "import"
PROFILES = FIXTURES / "profiles"
ENV_VARS = ("DATA_ENV", "TURSO_ORG", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN")


@pytest.fixture
def db(tmp_path, monkeypatch):
    for var in ENV_VARS:
        monkeypatch.delenv(var, raising=False)
    conn = connect(f"file:{tmp_path}/t.db")
    apply_migrations(conn, MIGRATIONS)
    return conn


def _count(db, table):
    return db.execute(f"SELECT count(*) AS n FROM {table}")[0]["n"]


# --- README / WATCHLIST.md parsers (moved from parse_readme_to_json.py) -----

PARSE_README = """# T

## Workload Clouds

* 🟢 [Alpha](https://alpha.io/) - Runs models. <!-- tags: llm-inference, gpu -->
* 🟡🔵 [Beta](https://beta.io/) - Early thing.

## Service Clouds

* 🟢 [Alpha](https://alpha.io/) - Runs models. <!-- tags: agent-native -->
* 🟢 [Gamma](https://gamma.io/) - Legacy bullet.
"""


def _parse(tmp_path):
    p = tmp_path / "README.md"
    p.write_text(PARSE_README)
    return {c["name"]: c for c in imp.parse_readme(str(p))}


def test_parse_readme_tags_and_description_split(tmp_path):
    a = _parse(tmp_path)["Alpha"]
    assert a["description"] == "Runs models."
    assert a["tags"] == ["llm-inference", "gpu", "agent-native"]
    assert a["categories"] == ["Workload Clouds", "Service Clouds"]


def test_parse_readme_unverified_flag(tmp_path):
    b = _parse(tmp_path)["Beta"]
    assert b["unverified"] is True and b["score"] == 2


def test_parse_readme_legacy_bullet_has_no_new_keys(tmp_path):
    g = _parse(tmp_path)["Gamma"]
    assert "tags" not in g and "unverified" not in g and g["score"] == 3


def test_parse_readme_output_is_json_serializable(tmp_path):
    json.dumps(list(_parse(tmp_path).values()))


def _git(repo, *args, date=None):
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "t",
        "GIT_AUTHOR_EMAIL": "t@t",
        "GIT_COMMITTER_NAME": "t",
        "GIT_COMMITTER_EMAIL": "t@t",
    }
    if date:
        env["GIT_AUTHOR_DATE"] = env["GIT_COMMITTER_DATE"] = date
    subprocess.run(["git", *args], cwd=repo, env=env, check=True, capture_output=True)


def test_build_date_added_map_uses_first_commit_adding_each_url(tmp_path):
    _git(tmp_path, "init", "-q")
    readme = tmp_path / "README.md"
    readme.write_text("## Workload Clouds\n\n* 🟢 [A](https://a.io/) - One.\n")
    _git(tmp_path, "add", "README.md")
    _git(tmp_path, "commit", "-q", "-m", "a", date="2025-01-02T12:00:00")
    readme.write_text(readme.read_text() + "* 🟢 [B](https://b.io/) - Two.\n")
    _git(tmp_path, "commit", "-q", "-am", "b", date="2025-03-04T12:00:00")

    assert imp._build_date_added_map(str(readme)) == {
        "https://a.io/": "2025-01-02",
        "https://b.io/": "2025-03-04",
    }
    # Entries carry their dateAdded; works regardless of the process CWD.
    entries = {e["name"]: e for e in imp.parse_readme(str(readme))}
    assert entries["B"]["dateAdded"] == "2025-03-04"


def test_build_date_added_map_outside_a_repo_is_empty(tmp_path):
    readme = tmp_path / "README.md"
    readme.write_text("## X\n\n* 🟢 [A](https://a.io/) - One.\n")
    assert imp._build_date_added_map(str(readme)) == {}


def test_parse_watchlist_rows():
    md = (
        "| Name | URL | Category | Date Added | Reason | Criteria Needed | Last Reviewed |\n"
        "|------|-----|----------|------------|--------|-----------------|---------------|\n"
        "| Iren | https://iren.com | GPU | 2026-03-18 | No pricing | Pricing | 2026-06-22 |\n"
        "| Short | https://short.example | too few cells |\n"
        "\nNot a table row.\n"
    )
    assert imp.parse_watchlist(md) == [
        {
            "name": "Iren",
            "url": "https://iren.com",
            "category": "GPU",
            "dateAdded": "2026-03-18",
            "reasonNotQualifying": "No pricing",
            "criteriaNeed": "Pricing",
            "lastReviewed": "2026-06-22",
        }
    ]


# --- clouds ----------------------------------------------------------------


def test_import_clouds_reads_entries(db):
    assert imp.import_clouds(db, IMPORT / "README.md") == 9
    akash = get_cloud(db, slug="akash-network")
    assert akash.category == "Infrastructure Clouds"
    assert akash.tags == ("open-source", "gpu")
    assert akash.score == 3
    assert get_cloud(db, slug="aethir").unverified is True


def test_import_clouds_idempotent(db):
    imp.import_clouds(db, IMPORT / "README.md")
    ids = {c.slug: c.id for c in list_clouds(db)}
    assert imp.import_clouds(db, IMPORT / "README.md") == 9
    assert _count(db, "clouds") == 9
    assert _count(db, "cloud_tags") == 4
    assert {c.slug: c.id for c in list_clouds(db)} == ids


def test_import_clouds_updates_changed_rows(db, tmp_path):
    imp.import_clouds(db, IMPORT / "README.md")
    cloud_id = get_cloud(db, url="https://codev.example/").id
    old = "🟡 [Codev](https://codev.example/) - Builds apps from prompts."
    new = "🟢 [Codev](https://codev.example/) - Ships apps. <!-- tags: gpu -->"
    edited = tmp_path / "README.md"
    edited.write_text((IMPORT / "README.md").read_text().replace(old, new))
    imp.import_clouds(db, edited)
    codev = get_cloud(db, url="https://codev.example/")
    assert (codev.id, codev.score, codev.description, codev.tags) == (
        cloud_id,
        3,
        "Ships apps.",
        ("gpu",),
    )


def test_import_rejects_multi_category(db):
    with pytest.raises(ValueError) as exc:
        imp.import_clouds(db, IMPORT / "README_multi.md")
    message = str(exc.value)
    assert "Pingcap (Infrastructure Clouds, Workload Clouds)" in message
    assert "Other (Workload Clouds, Service Clouds)" in message  # every offender listed
    assert "Solo" not in message
    assert _count(db, "clouds") == 0


def test_import_clouds_reports_all_invalid_and_writes_nothing(db):
    with pytest.raises(ValueError) as exc:
        imp.import_clouds(db, IMPORT / "README_bad.md")
    message = str(exc.value)
    assert "Bad Tag" in message and "invalid tags" in message
    assert "Blog" in message and "reserved" in message
    assert _count(db, "clouds") == 0  # the valid entry was not written either


# --- profiles --------------------------------------------------------------


def test_import_profiles_writes_and_overwrites(db):
    imp.import_clouds(db, IMPORT / "README.md")
    assert imp.import_profiles(db, PROFILES) == 9
    profile = get_profile(db, get_cloud(db, slug="1nce").id)
    assert profile.status == "reviewed" and profile.headquarters == "Berlin, Germany"
    assert len(get_profile(db, get_cloud(db, slug="example-updates").id).updates) == 2

    db.execute("UPDATE profiles SET tagline = 'stale'")
    assert imp.import_profiles(db, PROFILES) == 9
    assert get_profile(db, get_cloud(db, slug="1nce").id).tagline != "stale"
    assert _count(db, "profiles") == 9


def test_import_profiles_orphan_raises(db, tmp_path):
    imp.import_clouds(db, IMPORT / "README.md")
    profiles = tmp_path / "profiles"
    shutil.copytree(PROFILES, profiles)
    shutil.copy(PROFILES / "1nce.mdx", profiles / "ghost-one.mdx")
    shutil.copy(PROFILES / "1nce.mdx", profiles / "ghost-two.mdx")
    with pytest.raises(ValueError) as exc:
        imp.import_profiles(db, profiles)
    assert "ghost-one.mdx" in str(exc.value) and "ghost-two.mdx" in str(exc.value)
    assert _count(db, "profiles") == 0


# --- watchlist -------------------------------------------------------------


def test_import_watchlist_counts(db):
    assert imp.import_watchlist(db, IMPORT / "WATCHLIST.md") == 2
    assert imp.import_watchlist(db, IMPORT / "WATCHLIST.md") == 2  # idempotent
    rows = list_watchlist(db)
    assert [r.name for r in rows] == ["Opencode", "Iren"]
    assert rows[0].reason_not_qualifying == "Score 1/3: no pricing"
    assert rows[0].criteria_need == "Public pricing"
    assert rows[1].last_reviewed == "2026-06-22"


# --- submissions -----------------------------------------------------------


def _eval_comment(name, url, score, failed=()):
    rows = ""
    for crit in ("Transparent Public Pricing", "Usage-based Self-Service", "Production Indicators"):
        mark = ":x:" if crit in failed else ":white_check_mark:"
        rows += f"| {crit} | {mark} | ev |\n"
    return (
        "## Evaluation Results\n\n**Total Submitted:** 1\n\n---\n\n"
        f"### {name}\n\n**URL:** {url}\n**Score:** {score}/3 :red_circle:\n\n"
        "| Criteria | Status | Evidence |\n|----------|--------|----------|\n"
        f"{rows}\n**AI-Generated Entry:**\n- **Category:** Infrastructure Clouds\n\n---\n"
    )


def _issue(number, labels=(), state="open", closed_at=None):
    return {
        "number": number,
        "state": state,
        "closed_at": closed_at,
        "labels": [{"name": n} for n in labels],
    }


def _comment(body, at="2026-02-01T10:00:00Z", user_type="Bot"):
    return {"body": body, "created_at": at, "user": {"type": user_type}}


class FakeResponse:
    def __init__(self, data):
        self._data = data

    def raise_for_status(self):
        pass

    def json(self):
        return self._data


def _fake_github(monkeypatch, issues, comments):
    calls = []

    def fake_get(url, headers=None, params=None, timeout=None):
        params = params or {}
        calls.append((url, dict(params)))
        data = issues if url.endswith("/issues") else comments[int(url.split("/")[-2])]
        size, page = params["per_page"], params["page"]
        return FakeResponse(data[(page - 1) * size : page * size])

    monkeypatch.setattr(imp.requests, "get", fake_get)
    return calls


def test_import_submissions_maps_decisions(db, monkeypatch):
    imp.import_clouds(db, IMPORT / "README.md")
    imp.import_watchlist(db, IMPORT / "WATCHLIST.md")
    issues = [
        _issue(1),  # approved: URL is in clouds (trailing slash differs)
        _issue(2),  # watchlisted
        _issue(3, ["submission", "duplicate"], "closed"),
        _issue(4, ["submission", "rejected"], "closed", "2026-03-01T00:00:00Z"),
        _issue(5, ["submission", "rejected"], "open"),  # still open: not rejected yet
        _issue(6),
        {"number": 7, "state": "open", "labels": [], "pull_request": {}},
    ]
    pricing = ["Transparent Public Pricing"]
    comments = {
        1: [_comment("hello"), _comment(_eval_comment("Aethir", "https://aethir.com", 2))],
        2: [_comment(_eval_comment("Iren", "https://iren.com/", 1, pricing))],
        3: [_comment(_eval_comment("Dup", "https://dup.example/", 2))],
        4: [
            _comment(
                _eval_comment("Nope", "https://nope.example/", 0, ["Usage-based Self-Service"])
            )
        ],
        5: [_comment(_eval_comment("Open", "https://open.example/", 1))],
        6: [_comment("no evaluation here")],
    }
    _fake_github(monkeypatch, issues, comments)

    assert imp.import_submissions(db, "o/r", "tok") == 5
    subs = {s.issue_number: s for s in list_submissions(db)}
    assert set(subs) == {1, 2, 3, 4, 5}
    assert subs[1].decision == "approved"
    assert subs[1].cloud_id == get_cloud(db, url="https://aethir.com/").id
    assert subs[2].decision == "watchlisted"
    assert subs[3].decision == "duplicate"
    assert subs[4].decision == "rejected"
    assert subs[4].decided_at == "2026-03-01T00:00:00Z"
    assert subs[5].decision == "pending"
    assert subs[4].criteria == {"pricing": True, "self_service": False, "sla": True}
    assert subs[2].criteria == {"pricing": False, "self_service": True, "sla": True}
    assert subs[2].score == 1 and subs[2].name == "Iren"
    assert subs[1].category == "Infrastructure Clouds"
    assert subs[1].evaluated_at == "2026-02-01T10:00:00Z"
    assert "Evaluation Results" in subs[1].report_md


def test_import_submissions_duplicate_label_beats_listed_url(db, monkeypatch):
    imp.import_clouds(db, IMPORT / "README.md")
    issues = [_issue(1, ["submission", "duplicate"], "closed")]
    comments = {1: [_comment(_eval_comment("Aethir", "https://aethir.com/", 2))]}
    _fake_github(monkeypatch, issues, comments)
    assert imp.import_submissions(db, "o/r", "tok") == 1
    (sub,) = list_submissions(db)
    assert sub.decision == "duplicate" and sub.cloud_id is None


def test_import_submissions_ignores_non_bot_comments(db, monkeypatch):
    quoted = _eval_comment("Fake", "https://fake.example/", 3)
    comments = {
        1: [
            _comment(quoted, "2026-01-01T00:00:00Z", user_type="User"),
            _comment(_eval_comment("Real", "https://real.example/", 2), "2026-01-02T00:00:00Z"),
            _comment(quoted.replace("fake", "late"), "2026-01-03T00:00:00Z", user_type="User"),
        ]
    }
    _fake_github(monkeypatch, [_issue(1)], comments)
    assert imp.import_submissions(db, "o/r", "tok") == 1
    assert [s.url for s in list_submissions(db)] == ["https://real.example/"]


def test_import_submissions_latest_evaluation_per_url_and_multi_url(db, monkeypatch):
    def section(name, url, score, failed=()):
        return _eval_comment(name, url, score, failed).split("---\n\n", 1)[1]

    multi = (
        "## Evaluation Results\n\n**Total Submitted:** 2\n\n---\n\n"
        + section("Alpha", "https://alpha.example/", 3)
        + "\n"
        + section("Beta", "https://beta.example/", "?", ["Production Indicators"])
    )
    comments = {
        1: [
            _comment(_eval_comment("Alpha", "https://alpha.example/", 1), "2026-01-01T00:00:00Z"),
            _comment(multi, "2026-01-05T00:00:00Z"),
        ]
    }
    _fake_github(monkeypatch, [_issue(1)], comments)
    assert imp.import_submissions(db, "o/r", "tok") == 2
    subs = {s.url: s for s in list_submissions(db)}
    assert subs["https://alpha.example/"].score == 3  # latest comment wins
    assert subs["https://alpha.example/"].evaluated_at == "2026-01-05T00:00:00Z"
    assert subs["https://beta.example/"].score is None  # "?" -> NULL
    assert subs["https://beta.example/"].criteria["sla"] is False


def test_import_submissions_paginates_and_is_idempotent(db, monkeypatch):
    issues = [_issue(n) for n in range(1, 151)]
    comments = {
        n: [_comment(_eval_comment(f"S{n}", f"https://s{n}.example/", 2))] for n in range(1, 151)
    }
    calls = _fake_github(monkeypatch, issues, comments)
    assert imp.import_submissions(db, "o/r", "tok") == 150
    assert imp.import_submissions(db, "o/r", "tok") == 150
    assert _count(db, "submissions") == 150
    page2 = {"labels": "submission", "state": "all", "per_page": 100, "page": 2}
    assert ("https://api.github.com/repos/o/r/issues", page2) in calls


# --- CLI -------------------------------------------------------------------


def _clear_env(monkeypatch, *names):
    for var in names:
        monkeypatch.delenv(var, raising=False)


def test_main_dry_run_prints_counts(monkeypatch, capsys):
    _clear_env(monkeypatch, *ENV_VARS)
    code = imp.main(
        [
            "--dry-run",
            "--skip-submissions",
            "--readme",
            str(IMPORT / "README.md"),
            "--profiles-dir",
            str(PROFILES),
            "--watchlist",
            str(IMPORT / "WATCHLIST.md"),
        ]
    )
    assert code == 0
    assert capsys.readouterr().out.strip() == "clouds=9 profiles=9 watchlist=2"


def test_main_reports_errors_non_zero(monkeypatch, capsys):
    _clear_env(monkeypatch, *ENV_VARS)
    argv = ["--dry-run", "--skip-submissions", "--readme", str(IMPORT / "README_multi.md")]
    assert imp.main(argv) == 1
    assert "Pingcap" in capsys.readouterr().out


def test_main_requires_token_for_submissions(monkeypatch):
    _clear_env(monkeypatch, "GH_TOKEN", "GITHUB_TOKEN")
    assert imp.main(["--dry-run"]) == 2


# --- dateAdded safety and --dry-run isolation (final review #8, #9) ----------


def test_build_date_added_map_relative_path_from_another_cwd(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    _git(repo, "init", "-q")
    readme = repo / "README.md"
    readme.write_text("## Workload Clouds\n\n* 🟢 [A](https://a.io/) - One.\n")
    _git(repo, "add", "README.md")
    _git(repo, "commit", "-q", "-m", "a", date="2025-01-02T12:00:00")
    monkeypatch.chdir(tmp_path)  # README path relative to the process cwd, not the repo
    assert imp._build_date_added_map("repo/README.md") == {"https://a.io/": "2025-01-02"}


def _undated_readme(tmp_path):
    readme = tmp_path / "README.md"
    shutil.copy(IMPORT / "README.md", readme)  # outside any git repo: no dates at all
    return readme


def test_import_clouds_warns_loudly_when_dates_are_missing(db, tmp_path, capsys):
    assert imp.import_clouds(db, _undated_readme(tmp_path)) == 9
    err = capsys.readouterr().err
    assert "WARNING" in err
    assert "9 of 9 entries have no dateAdded" in err


def test_import_clouds_require_dates_fails_and_writes_nothing(db, tmp_path):
    with pytest.raises(ValueError, match="dateAdded"):
        imp.import_clouds(db, _undated_readme(tmp_path), require_dates=True)
    assert _count(db, "clouds") == 0


def test_date_warnings_flags_a_shallow_clone(monkeypatch, tmp_path):
    monkeypatch.setattr(imp, "_is_shallow_clone", lambda path: True)
    entries = [{"name": "A", "dateAdded": "2025-01-01"}]
    assert any("shallow" in w for w in imp.date_warnings(str(tmp_path / "README.md"), entries))


def test_date_warnings_quiet_when_dates_present(monkeypatch, tmp_path):
    monkeypatch.setattr(imp, "_is_shallow_clone", lambda path: False)
    entries = [{"name": f"E{i}", "dateAdded": "2025-01-01"} for i in range(20)]
    entries.append({"name": "New"})  # 1 of 21 undated (< 5%): fine
    assert imp.date_warnings(str(tmp_path / "README.md"), entries) == []


def test_main_require_dates_flag(monkeypatch, tmp_path, capsys):
    _clear_env(monkeypatch, *ENV_VARS)
    argv = [
        "--dry-run",
        "--skip-submissions",
        "--require-dates",
        "--readme",
        str(_undated_readme(tmp_path)),
        "--profiles-dir",
        str(PROFILES),
        "--watchlist",
        str(IMPORT / "WATCHLIST.md"),
    ]
    assert imp.main(argv) == 1
    assert "dateAdded" in capsys.readouterr().out


def test_main_dry_run_ignores_data_env(monkeypatch, capsys):
    monkeypatch.setenv("DATA_ENV", "production")
    monkeypatch.setenv("TURSO_ORG", "datum")
    monkeypatch.setenv("TURSO_DATABASE_URL", "libsql://alt-cloud-datum.turso.io")
    monkeypatch.setenv("TURSO_AUTH_TOKEN", "x")

    def no_network(*a, **kw):
        raise AssertionError("--dry-run must not reach Turso")

    monkeypatch.setattr("lib.db.requests.post", no_network)
    code = imp.main(
        [
            "--dry-run",
            "--skip-submissions",
            "--readme",
            str(IMPORT / "README.md"),
            "--profiles-dir",
            str(PROFILES),
            "--watchlist",
            str(IMPORT / "WATCHLIST.md"),
        ]
    )
    out = capsys.readouterr().out
    assert code == 0, out
    assert out.strip() == "clouds=9 profiles=9 watchlist=2"


def test_parse_evaluation_extracts_failed_criteria():
    url = "https://acme.example/"
    comment = {
        "body": (
            "## Evaluation Results\n\n### Acme Cloud\n\n"
            f"**URL:** {url}\n**Score:** 1/3\n**Category:** Infrastructure Clouds\n\n"
            "| Criterion | Result |\n|---|---|\n"
            "| Transparent Public Pricing | :x: |\n"
            "| Usage-based Self-Service | :white_check_mark: |\n"
            "| Production Indicators | :x: |\n"
        )
    }
    data = imp.parse_evaluation([comment])
    assert data["url"] == url
    assert data["score"] == "1"
    assert data["failed"] == ["Transparent Public Pricing", "Production Indicators"]


# --- seeding from clouds.json (the README no longer carries the list) -------

CLOUDS_JSON = [
    {
        "name": "Alpha Cloud",
        "url": "https://alpha.example/",
        "description": "Provides alpha compute.",
        "score": 3,
        "categories": ["Infrastructure Clouds"],
        "tags": ["gpu"],
        "dateAdded": "2026-01-02",
    },
    {
        "name": "Beta Cloud",
        "url": "https://beta.example/",
        "description": "Provides beta hosting.",
        "score": 2,
        "categories": ["Workload Clouds"],
        "unverified": True,
        "dateAdded": "2026-02-03",
    },
]


def test_load_json_array_reads_a_file(tmp_path):
    f = tmp_path / "clouds.json"
    f.write_text(json.dumps(CLOUDS_JSON))
    assert imp.load_json_array(str(f)) == CLOUDS_JSON


def test_load_json_array_rejects_a_non_array(tmp_path):
    f = tmp_path / "clouds.json"
    f.write_text(json.dumps({"clouds": []}))
    with pytest.raises(ValueError, match="JSON array"):
        imp.load_json_array(str(f))


def test_import_cloud_entries_upserts_by_url(db):
    assert imp.import_cloud_entries(db, CLOUDS_JSON) == 2
    assert imp.import_cloud_entries(db, CLOUDS_JSON) == 2  # idempotent
    assert _count(db, "clouds") == 2
    beta = get_cloud(db, url="https://beta.example/")
    assert beta.unverified
    assert beta.category == "Workload Clouds"


def test_main_seeds_from_clouds_json(tmp_path, monkeypatch, capsys):
    f = tmp_path / "clouds.json"
    f.write_text(json.dumps(CLOUDS_JSON))
    for var in ENV_VARS:
        monkeypatch.delenv(var, raising=False)
    profiles = tmp_path / "profiles"
    profiles.mkdir()
    rc = imp.main(
        [
            "--dry-run",
            "--skip-submissions",
            "--clouds-json",
            str(f),
            "--profiles-dir",
            str(profiles),
            "--watchlist",
            str(IMPORT / "WATCHLIST.md"),
        ]
    )
    assert rc == 0
    assert "clouds=2" in capsys.readouterr().out


def test_import_watchlist_entries_from_json_shape(db):
    entries = [
        {
            "id": 1,
            "name": "Gamma",
            "url": "https://gamma.example/",
            "category": "Workload Clouds",
            "dateAdded": "2026-03-04",
            "reasonNotQualifying": "Score 1/3: no pricing",
            "criteriaNeed": "Transparent Public Pricing",
            "lastReviewed": "2026-04-05",
        }
    ]
    assert imp.import_watchlist_entries(db, entries) == 1
    assert imp.import_watchlist_entries(db, entries) == 1  # idempotent
    assert _count(db, "watchlist") == 1
