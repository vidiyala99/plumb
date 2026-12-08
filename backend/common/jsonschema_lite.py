"""The subset of JSON Schema draft 2020-12 the two schemas use, stdlib only.

Supported: $ref (local "#/$defs/..."), type, required, properties, additionalProperties, enum, const,
pattern, minimum, maximum, minLength, items, minItems, oneOf, anyOf, allOf, if/then, format (date-time, date).
Any other keyword raises, so a schema cannot silently rely on something this file ignores.
"""
import re

KNOWN = {"$schema", "$id", "$defs", "$ref", "$comment", "title", "description", "type", "required", "properties",
         "additionalProperties", "enum", "const", "pattern", "minimum", "maximum", "minLength", "items",
         "minItems", "oneOf", "anyOf", "allOf", "if", "then", "format"}
FORMATS = {"date-time": re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$"), "date": re.compile(r"^\d{4}-\d{2}-\d{2}$")}
TYPES = {"object": dict, "array": list, "string": str, "boolean": bool, "null": type(None)}


def _is_type(v, t):
    if t == "integer":
        return isinstance(v, int) and not isinstance(v, bool)
    if t == "number":
        return isinstance(v, (int, float)) and not isinstance(v, bool)
    return isinstance(v, TYPES[t])


def validate(instance, schema, root=None, path="$"):
    """Return a list of 'path: message' strings; empty means valid."""
    root = root if root is not None else schema
    unknown = set(schema) - KNOWN
    if unknown:
        raise ValueError(f"schema keyword(s) not supported: {sorted(unknown)} at {path}")
    if "$ref" in schema:
        node = root
        for part in schema["$ref"].removeprefix("#/").split("/"):
            node = node[part]
        return validate(instance, node, root, path)
    errs = []
    if "type" in schema:
        types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        if not any(_is_type(instance, t) for t in types):
            return [f"{path}: expected {'/'.join(types)}, got {type(instance).__name__}"]
    if "const" in schema and instance != schema["const"]:
        errs.append(f"{path}: must be {schema['const']!r}")
    if "enum" in schema and instance not in schema["enum"]:
        errs.append(f"{path}: {instance!r} not in {schema['enum']}")
    if isinstance(instance, str):
        if "pattern" in schema and not re.search(schema["pattern"], instance):
            errs.append(f"{path}: {instance!r} does not match {schema['pattern']}")
        if "minLength" in schema and len(instance) < schema["minLength"]:
            errs.append(f"{path}: shorter than {schema['minLength']}")
        if "format" in schema and not FORMATS[schema["format"]].match(instance):
            errs.append(f"{path}: not a {schema['format']}")
    if _is_type(instance, "number"):
        if "minimum" in schema and instance < schema["minimum"]:
            errs.append(f"{path}: below {schema['minimum']}")
        if "maximum" in schema and instance > schema["maximum"]:
            errs.append(f"{path}: above {schema['maximum']}")
    if isinstance(instance, dict):
        for key in schema.get("required", []):
            if key not in instance:
                errs.append(f"{path}: missing {key}")
        props = schema.get("properties", {})
        for key, val in instance.items():
            if key in props:
                errs += validate(val, props[key], root, f"{path}.{key}")
            elif schema.get("additionalProperties") is False:
                errs.append(f"{path}: unexpected field {key}")
            elif isinstance(schema.get("additionalProperties"), dict):
                errs += validate(val, schema["additionalProperties"], root, f"{path}.{key}")
    if isinstance(instance, list):
        if "minItems" in schema and len(instance) < schema["minItems"]:
            errs.append(f"{path}: fewer than {schema['minItems']} items")
        if "items" in schema:
            for i, item in enumerate(instance):
                errs += validate(item, schema["items"], root, f"{path}[{i}]")
    for sub in schema.get("allOf", []):
        errs += validate(instance, sub, root, path)
    if "if" in schema and not validate(instance, schema["if"], root, path):
        errs += validate(instance, schema.get("then", {}), root, path)
    if "anyOf" in schema:
        results = [validate(instance, s, root, path) for s in schema["anyOf"]]
        if all(results):
            errs.append(f"{path}: matches none of anyOf ({min(results, key=len)[0]})")
    if "oneOf" in schema:
        results = [validate(instance, s, root, path) for s in schema["oneOf"]]
        ok = [r for r in results if not r]
        if len(ok) != 1:
            # Report the branch that failed least: for a tagged union that is the branch of the row's own kind.
            errs += [f"{path}: matches {len(ok)} of oneOf"] if ok else min(results, key=len)
    return errs
