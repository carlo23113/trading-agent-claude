"""Generate Pydantic models from the shared JSON Schemas: generate_contracts.py SCHEMA_DIR OUT."""

import json
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any


def without_format(node: Any) -> Any:
    """Keep instants as strings: the shared regex already enforces UTC in both languages."""
    if isinstance(node, dict):
        return {
            key: without_format(value)
            for key, value in node.items()
            if not (key == "format" and value == "date-time")
        }
    if isinstance(node, list):
        return [without_format(v) for v in node]
    return node


def main(schema_dir: Path, output: Path) -> None:
    definitions = {}
    for path in sorted(schema_dir.glob("*.schema.json")):
        schema = without_format(json.loads(path.read_text()))
        schema.pop("$schema")
        schema.pop("$id")
        definitions[schema["title"]] = schema
    combined = {
        "$schema": "http://json-schema.org/draft-07/schema#",
        "title": "ContractBundle",
        "type": "object",
        "additionalProperties": False,
        "properties": {name: {"$ref": f"#/definitions/{name}"} for name in definitions},
        "definitions": definitions,
    }
    with tempfile.TemporaryDirectory() as tmp:
        source = Path(tmp) / "contracts.json"
        generated = Path(tmp) / "contracts.py"
        source.write_text(json.dumps(combined))
        subprocess.run(
            [
                "datamodel-codegen",
                "--input", str(source),
                "--input-file-type", "jsonschema",
                "--output", str(generated),
                "--output-model-type", "pydantic_v2.BaseModel",
                "--target-python-version", "3.12",
                "--enum-field-as-literal", "all",
                "--use-annotated",
                "--use-standard-collections",
                "--use-union-operator",
                "--enable-faux-immutability",
                "--disable-timestamp",
                "--collapse-root-models",
                "--collapse-constrained-root-models-as-annotated",
                "--formatters", "ruff-format",
            ],
            check=True,
        )  # fmt: skip
        # Generated and formatted in a neutral directory, so the result never depends on OUT.
        subprocess.run(
            ["ruff", "format", "-q", "--config", "pyproject.toml", str(generated)], check=True
        )
        output.write_text(generated.read_text())


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
