#!/usr/bin/env python3
"""Checks action.yml against SchemaStore's GitHub Action schema, and every workflow (the example and the action's own)
against the GitHub Workflow schema. Offline: the schemas are in schemas/. Needs PyYAML and jsonschema."""
import json
import pathlib
import sys

import jsonschema
import yaml

here = pathlib.Path(__file__).resolve().parent.parent
action = json.loads((here / "schemas/github-action.json").read_text())
workflow = json.loads((here / "schemas/github-workflow.json").read_text())
checks = [(here / "action.yml", action)]
checks += [(p, workflow) for p in sorted((here / "examples").glob("*.yml"))]
checks += [(p, workflow) for p in sorted((here / ".github/workflows").glob("*.yml"))]
bad = 0
for path, schema in checks:
    # YAML 1.1 reads a bare "on" as true; GitHub reads it as the key "on".
    data = yaml.safe_load(path.read_text())
    if schema is workflow and True in data:
        data["on"] = data.pop(True)
    errors = list(jsonschema.Draft7Validator(schema).iter_errors(data))
    rel = path.relative_to(here)
    if errors:
        bad += 1
        for e in errors:
            print(f"{rel}: {'/'.join(map(str, e.path))}: {e.message}")
    else:
        print(f"{rel}: valid")
sys.exit(1 if bad else 0)
