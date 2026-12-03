#!/usr/bin/env python3
"""Local, deterministic OOXML import. Never edit the approved document wording."""
import hashlib
import json
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
FILES = [
    ("marketplace", "Marketplace Platform Terms & Conditions", "/terms", "0_2026.10.22_-_Marketplace_Platform_Terms_&_Conditions_-_Naby_1792793685027.docx"),
    ("website", "Website Terms & Conditions", "/website-terms", "0_2026.10.22_-_Website_Terms_&_Conditions_-_Nabya_(PR-036281-_1792793567840.docx"),
    ("privacy", "Privacy Policy", "/privacy", "0_2026.10.22_-_Privacy_Policy_-_Nabya_(PR-036281-001)_-_Final_1792793593354.docx"),
    ("cookies", "Cookies Policy", "/cookies", "0_2026.10.22_-_Cookies_Policy_(Standard)_-_Nabya_(PR-036281-0_1792793630425.docx"),
    ("email", "Email Disclaimer", "/email-disclaimer", "0_2026.10.22_-_Email_Disclaimer_-_Nabya_(PR-036281-001)_-_Fin_1792793646785.docx"),
]


def digest(data):
    return hashlib.sha256(data).hexdigest()


def import_document(source):
    with ZipFile(source) as z:
        body = ET.fromstring(z.read("word/document.xml")).find(W + "body")
        if body.findall(".//" + W + "ins") or body.findall(".//" + W + "del"):
            raise ValueError("Tracked changes found; do not publish a markup document")
        styles = ET.fromstring(z.read("word/styles.xml"))
        style_map = {s.get(W + "styleId"): s for s in styles.findall(W + "style")}
        nums = ET.fromstring(z.read("word/numbering.xml")) if "word/numbering.xml" in z.namelist() else ET.Element("empty")
        abstract = {n.get(W + "abstractNumId"): n for n in nums.findall(W + "abstractNum")}
        num_map = {n.get(W + "numId"): n for n in nums.findall(W + "num")}
        rels = ET.fromstring(z.read("word/_rels/document.xml.rels"))
        links = {r.get("Id"): r.get("Target") for r in rels if r.get("TargetMode") == "External"}
        counters = {}

        def props(p):
            result = {}
            pp = p.find(W + "pPr")
            sid = pp.find(W + "pStyle") if pp is not None else None
            sid = sid.get(W + "val") if sid is not None else None
            chain = []
            while sid and sid in style_map and sid not in chain:
                chain.append(sid)
                parent = style_map[sid].find(W + "basedOn")
                sid = parent.get(W + "val") if parent is not None else None
            for properties in [style_map[s].find(W + "pPr") for s in reversed(chain)] + [pp]:
                if properties is not None:
                    for node in properties:
                        result[node.tag] = node
            return result

        def ordinal(n, fmt):
            if fmt in ("lowerLetter", "upperLetter"):
                s = ""
                while n:
                    n, r = divmod(n - 1, 26)
                    s = chr(97 + r) + s
                return s.upper() if fmt == "upperLetter" else s
            if fmt in ("lowerRoman", "upperRoman"):
                s = ""
                for v, r in [(1000,"M"),(900,"CM"),(500,"D"),(400,"CD"),(100,"C"),(90,"XC"),(50,"L"),(40,"XL"),(10,"X"),(9,"IX"),(5,"V"),(4,"IV"),(1,"I")]:
                    while n >= v:
                        n -= v
                        s += r
                return s.lower() if fmt == "lowerRoman" else s
            return str(n)

        def paragraph(p):
            properties = props(p)
            number = properties.get(W + "numPr")
            label, level = "", 0
            if number is not None:
                ni, li = number.find(W + "numId"), number.find(W + "ilvl")
                level = int(li.get(W + "val", "0")) if li is not None else 0
                key = ni.get(W + "val") if ni is not None else None
                definition = num_map.get(key)
                if definition is not None:
                    a = definition.find(W + "abstractNumId")
                    levels = abstract[a.get(W + "val")]
                    lvl = levels.find(f"{W}lvl[@{W}ilvl='{level}']")
                    if lvl is not None:
                        state = counters.setdefault(key, {})
                        start = lvl.find(W + "start")
                        initial = int(start.get(W + "val", "1")) if start is not None else 1
                        override = definition.find(f"{W}lvlOverride[@{W}ilvl='{level}']/{W}startOverride")
                        if override is not None:
                            initial = int(override.get(W + "val"))
                        state[level] = state.get(level, initial - 1) + 1
                        for deeper in list(state):
                            if deeper > level:
                                del state[deeper]
                        template = lvl.find(W + "lvlText")
                        label = template.get(W + "val", "") if template is not None else ""
                        for i in range(9):
                            il = levels.find(f"{W}lvl[@{W}ilvl='{i}']")
                            fmt = il.find(W + "numFmt") if il is not None else None
                            label = label.replace("%" + str(i + 1), ordinal(state.get(i, 1), fmt.get(W + "val", "decimal") if fmt is not None else "decimal"))
                        if lvl.find(W + "numFmt") is not None and lvl.find(W + "numFmt").get(W + "val") == "bullet":
                            label = "•"
            runs = []
            for node in p:
                href = links.get(node.get(R + "id")) if node.tag == W + "hyperlink" else None
                for run in ([node] if node.tag == W + "r" else node.findall(".//" + W + "r")):
                    text = ""
                    for item in run:
                        if item.tag == W + "t":
                            text += item.text or ""
                        elif item.tag == W + "tab":
                            text += "\t"
                        elif item.tag in (W + "br", W + "cr"):
                            text += "\n"
                        elif item.tag == W + "noBreakHyphen":
                            text += "\u2011"
                    if text:
                        rp = run.find(W + "rPr")
                        runs.append({"text": text, "bold": rp is not None and rp.find(W + "b") is not None,
                                     "italic": rp is not None and rp.find(W + "i") is not None,
                                     "href": href if href and href.startswith(("https://", "http://", "mailto:")) else None})
            outline = properties.get(W + "outlineLvl")
            return {"type": "paragraph", "runs": runs, "label": label, "level": level,
                    "heading": int(outline.get(W + "val")) + 1 if outline is not None else None}

        def blocks(parent):
            result = []
            for child in parent:
                if child.tag == W + "p":
                    result.append(paragraph(child))
                elif child.tag == W + "tbl":
                    result.append({"type": "table", "rows": [
                        [blocks(cell) for cell in row.findall(W + "tc")]
                        for row in child.findall(W + "tr")]})
            return result

        result = blocks(body)

        def plain(items):
            return [r["text"] for b in items for r in b.get("runs", [])] + [
                t for b in items if b["type"] == "table" for row in b["rows"] for cell in row for t in plain(cell)]

        # Compare text with source in exact document order (including table cells).
        def ordered_text(items):
            out = []
            for b in items:
                if b["type"] == "paragraph":
                    out.extend(r["text"] for r in b["runs"])
                else:
                    for row in b["rows"]:
                        for cell in row:
                            out.extend(ordered_text(cell))
            return "".join(out)

        source_text = "".join(n.text or "" for n in body.iter(W + "t"))
        imported_text = ordered_text(result)
        # Tabs/line breaks are explicit OOXML nodes rather than w:t text.
        if imported_text.replace("\t", "").replace("\n", "") != source_text.replace("\t", "").replace("\n", ""):
            raise ValueError(f"Text extraction mismatch: {source.name}")
        return result, digest(imported_text.encode()), len(source_text)


def publication_copy(source, target):
    """Strip review/author metadata, never legal wording or uploaded originals."""
    removed = []
    with zipfile.ZipFile(source) as src:
        for name in src.namelist():
            if name.startswith(("word/comments", "word/people", "docProps/", "customXml/")):
                removed.append(name)
        with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED) as out:
            for entry in src.infolist():
                if entry.filename in removed:
                    continue
                data = src.read(entry.filename)
                if entry.filename.endswith(".rels") or entry.filename == "[Content_Types].xml":
                    root = ET.fromstring(data)
                    for child in list(root):
                        value = child.get("PartName", "").lstrip("/") + child.get("Target", "")
                        relation_type = child.get("Type", "").lower()
                        if (any(part in value for part in ("comments", "people", "docProps/", "customXml/"))
                                or relation_type.endswith("/attachedtemplate")):
                            root.remove(child)
                    data = ET.tostring(root, encoding="utf-8", xml_declaration=True)
                elif entry.filename.startswith("word/") and entry.filename.endswith(".xml"):
                    root = ET.fromstring(data)
                    changed = False
                    for parent in root.iter():
                        for child in list(parent):
                            if child.tag in {W + "commentRangeStart", W + "commentRangeEnd", W + "commentReference", W + "attachedTemplate"}:
                                parent.remove(child)
                                changed = True
                    if changed:
                        # ElementTree can rewrite namespace prefixes. Preserve the
                        # document's other XML bytes and remove only empty markers.
                        import re
                        data = re.sub(rb"<w:(?:commentRangeStart|commentRangeEnd|commentReference|attachedTemplate)\b[^>]*/>", b"", data)
                out.writestr(entry, data)
    with zipfile.ZipFile(source) as src, zipfile.ZipFile(target) as published:
        for name in src.namelist():
            if name.startswith("word/") and name.endswith(".xml") and name not in removed:
                before = [n.text for n in ET.fromstring(src.read(name)).iter(W + "t")]
                after = [n.text for n in ET.fromstring(published.read(name)).iter(W + "t")]
                if before != after:
                    raise ValueError(f"Publication wording changed: {name}")
                if any(n.tag in {W + "commentRangeStart", W + "commentRangeEnd", W + "commentReference"}
                       for n in ET.fromstring(published.read(name)).iter()):
                    raise ValueError(f"Unremoved comment marker: {name}")
    return digest(target.read_bytes())


def main():
    output = ROOT / "artifacts/nabya/src/legal/content"
    public = ROOT / "artifacts/nabya/public/legal/2026-10-22"
    output.mkdir(parents=True, exist_ok=True)
    public.mkdir(parents=True, exist_ok=True)
    manifest = {"version": "2026-10-22", "ownerApproved": True, "documents": []}
    for key, title, route, filename in FILES:
        source = ROOT / "attached_assets" / filename
        content, text_hash, characters = import_document(source)
        metadata = {"id": key, "title": title, "route": route, "version": "2026-10-22",
                    "sourceFile": filename, "sourceSha256": digest(source.read_bytes()),
                    "textSha256": text_hash, "sourceCharacters": characters,
                    "download": f"/legal/2026-10-22/{key}.docx"}
        metadata["publicationSha256"] = publication_copy(source, public / f"{key}.docx")
        metadata["publicationNote"] = "Publication copy: review comments and document-author metadata removed; legal wording unchanged. Source hash identifies untouched upload."
        (output / f"{key}.json").write_text(json.dumps({"metadata": metadata, "blocks": content}, ensure_ascii=False, indent=2) + "\n")
        if key == "email":
            paragraphs = ["".join(r["text"] for r in b["runs"])
                          for b in content if b["type"] == "paragraph"]
            email = {"version": metadata["version"], "sourceSha256": metadata["sourceSha256"],
                     "paragraphs": paragraphs}
            (ROOT / "artifacts/api-server/src/lib/legal-email-disclaimer.json").write_text(
                json.dumps(email, ensure_ascii=False, indent=2) + "\n")
        manifest["documents"].append(metadata)
        print(f"{key}: {characters} characters; exact source text verified; SHA256 {metadata['sourceSha256']}")
    (output / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    # API needs only the approved version/hash registry, never legal prose duplication.
    (ROOT / "artifacts/api-server/src/lib/legal-manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()
