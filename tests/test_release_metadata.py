"""Release-facing metadata must not point at the previous package version."""

from __future__ import annotations

import re
import tomllib
from pathlib import Path

from packaging.requirements import Requirement
from packaging.specifiers import SpecifierSet

import veha

REPO = Path(__file__).resolve().parents[1]


def test_readme_matches_version_tag_links_and_atlas_requirement():
    readme = (REPO / "README.md").read_text(encoding="utf-8")
    project = tomllib.loads((REPO / "pyproject.toml").read_text(encoding="utf-8"))
    dependencies = [
        Requirement(item) for item in project["project"]["dependencies"]
    ]
    atlas = next(item for item in dependencies if item.name == "partest-atlas")

    assert f"**Статус: alpha ({veha.__version__})**" in readme
    documented_atlas = re.search(r"`partest-atlas` \(`([^`]+)`\)", readme)
    assert documented_atlas is not None
    assert SpecifierSet(documented_atlas.group(1)) == atlas.specifier
    tag_links = re.findall(r"/blob/(v\d+\.\d+\.\d+)/", readme)
    assert tag_links
    assert set(tag_links) == {f"v{veha.__version__}"}
