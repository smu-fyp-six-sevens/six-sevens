"""Generates docs/architecture/six-sevens-presentation.drawio: four slide diagrams (no titles: each slide carries
its own). Edit here, then run from the repo root:
    python docs/architecture/build_presentation_diagrams.py docs/architecture/six-sevens-presentation.drawio

1 Cost ladder · 2 Model proposes, code decides · 3 One chart, any Kubernetes · 4 Release gates.
Everything is on the 10 px grid and every arrow is straight; `_check` stops the build otherwise.
"""

import sys
from pathlib import Path
from xml.sax.saxutils import quoteattr

OUT = Path(sys.argv[1])

KIND = {  # fill, stroke
    "code": ("#ffffff", "#333333"),
    "sonnet": ("#dae8fc", "#6c8ebf"),
    "haiku": ("#d5e8d4", "#82b366"),
    "vision": ("#e1d5e7", "#9673a6"),
    "officer": ("#ffe6cc", "#d79b00"),
    "gcp": ("#ffffff", "#4285F4"),
    "noai": ("#f5f5f5", "#666666"),
    "fail": ("#f8cecc", "#b85450"),
}
BOX = "rounded=1;whiteSpace=wrap;html=1;arcSize=8;strokeWidth=2;fillColor={};strokeColor={};verticalAlign=middle;"
EVENT = "rounded=1;whiteSpace=wrap;html=1;arcSize=50;strokeWidth=2;fillColor=#e1d5e7;strokeColor=#9673a6;fontSize=16;"
BAR = "rounded=1;whiteSpace=wrap;html=1;arcSize=30;strokeWidth=2;fillColor=#ffffff;strokeColor=#333333;fontSize=16;"
EDGE = "html=1;endArrow=block;endSize=8;strokeWidth=2;fontSize=14;labelBackgroundColor=#ffffff;"
ELBOW = "edgeStyle=orthogonalEdgeStyle;rounded=0;" + EDGE


class Page:
    def __init__(self, name: str, width: int, height: int):
        self.name, self.width, self.height = name, width, height
        self.cells: list[str] = []
        self.geo: dict[str, tuple[int, int, int, int]] = {}
        self.n = 1

    def _add(self, value, style, x, y, w, h):
        assert all(v % 10 == 0 for v in (x, y, w, h)), f"off the 10 px grid: {value!r} {(x, y, w, h)}"
        self.n += 1
        cid = f"p{self.name[0]}{self.n}"
        self.geo[cid] = (x, y, w, h)
        self.cells.append(
            f'<mxCell id="{cid}" value={quoteattr(value)} style="{style}" vertex="1" parent="1">'
            f'<mxGeometry x="{x}" y="{y}" width="{w}" height="{h}" as="geometry"/></mxCell>'
        )
        return cid

    def text(self, value, x, y, w, h, extra=""):
        return self._add(value, "text;html=1;whiteSpace=wrap;align=left;verticalAlign=top;" + extra, x, y, w, h)

    def box(self, kind, title, detail, x, y, w, h, tag=""):
        fill, stroke = KIND[kind]
        value = (
            (f"<font style='font-size:12px;color:#777777'>{tag}</font><br>" if tag else "")
            + f"<b style='font-size:20px'>{title}</b>"
            + (f"<br><font style='font-size:15px'>{detail}</font>" if detail else "")
        )
        return self._add(value, BOX.format(fill, stroke), x, y, w, h)

    def event(self, value, x, y, w, h):
        return self._add(value, EVENT, x, y, w, h)

    def bar(self, value, x, y, w, h):
        return self._add(value, BAR, x, y, w, h)

    def _check(self, value, lo, size, what):
        if value % 10 or not lo <= value <= lo + size:
            raise ValueError(f"{what}: {value} is off the grid or outside the box ({lo}..{lo + size})")

    def _edge(self, src, dst, text, style, exit, entry, points=()):
        self.n += 1
        pts = "".join(f'<mxPoint x="{x}" y="{y}"/>' for x, y in points)
        geometry = (f'<mxGeometry relative="1" as="geometry"><Array as="points">{pts}</Array></mxGeometry>'
                    if pts else '<mxGeometry relative="1" as="geometry"/>')
        style += f"exitX={exit[0]};exitY={exit[1]};exitDx=0;exitDy=0;entryX={entry[0]};entryY={entry[1]};entryDx=0;entryDy=0;"
        self.cells.append(
            f'<mxCell id="p{self.name[0]}{self.n}" value={quoteattr(text)} style="{style}" edge="1" parent="1" '
            f'source="{src}" target="{dst}">{geometry}</mxCell>'
        )

    def vertical(self, src, dst, x, text="", dashed=False):
        (sx, sy, sw, sh), (dx, dy, dw, dh) = self.geo[src], self.geo[dst]
        self._check(x, sx, sw, "vertical start")
        self._check(x, dx, dw, "vertical end")
        down = dy > sy
        self._edge(src, dst, text, EDGE + ("dashed=1;" if dashed else ""),
                   ((x - sx) / sw, 1 if down else 0), ((x - dx) / dw, 0 if down else 1))

    def across(self, src, dst, y, text="", dashed=False):
        (sx, sy, sw, sh), (dx, dy, dw, dh) = self.geo[src], self.geo[dst]
        self._check(y, sy, sh, "horizontal start")
        self._check(y, dy, dh, "horizontal end")
        right = dx > sx
        self._edge(src, dst, text, EDGE + ("dashed=1;" if dashed else ""),
                   (1 if right else 0, (y - sy) / sh), (0 if right else 1, (y - dy) / dh))

    def elbow(self, src, dst, via_y, text=""):
        """Down from src's bottom centre to via_y, across, then down into dst's top centre."""
        (sx, sy, sw, sh), (dx, dy, dw, dh) = self.geo[src], self.geo[dst]
        a, b = sx + sw // 2, dx + dw // 2
        self._edge(src, dst, text, ELBOW, (0.5, 1), (0.5, 0), [(a, via_y), (b, via_y)])

    def legend(self, x, y, items):
        for i, (kind, text) in enumerate(items):
            fill, stroke = KIND[kind]
            left = x + i * 180
            self._add("", f"rounded=1;html=1;strokeWidth=2;fillColor={fill};strokeColor={stroke};", left, y, 20, 20)
            self.text(text, left + 30, y, 140, 20, "fontSize=14;")

    def xml(self) -> str:
        return (
            f'<diagram name={quoteattr(self.name)} id="page-{self.name[0]}">'
            f'<mxGraphModel grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" '
            f'pageScale="1" pageWidth="{self.width}" pageHeight="{self.height}" math="0" shadow="0">'
            f'<root><mxCell id="0"/><mxCell id="1" parent="0"/>{"".join(self.cells)}</root></mxGraphModel></diagram>'
        )


def cost_ladder() -> Page:
    """Cheap by design: each step runs only when the one before it can't settle the question."""
    p = Page("1 Cost ladder", 1420, 560)
    rungs = [
        ("code", "Code first", "FREE",
         "Rules classify most documents<br>PDF text, OCR, metadata<br>13 forensic checks<br>registry lookups"),
        ("haiku", "Haiku", "SMALL JOBS",
         "Second-opinion classifier<br>3 detection specialists<br>evidence requests<br>summary · adverse media"),
        ("sonnet", "Sonnet", "JUDGEMENT",
         "Classifier and extractor<br>detection lead<br>case planner and judge"),
        ("vision", "Vision", "ONLY WHEN NEEDED",
         "Scans and photos<br>one cropped read<br>for a weak field"),
    ]
    xs = [40 + i * 360 for i in range(4)]  # 40, 400, 760, 1120; 270 wide, 90 apart
    ids = [p.box(kind, title, detail, x, 60, 270, 200, tag) for (kind, title, tag, detail), x in zip(rungs, xs)]
    for a, b in zip(ids, ids[1:]):
        p.across(a, b, 160)
    p.text("<b>Each step runs only when the one before can't settle it · cost per call rises →</b>",
           40, 290, 1350, 30, "fontSize=17;fontColor=#555555;align=center;")
    p.bar("<b>Rules classify 149 of 161 documents</b> · prompt caching on the agents' instructions · "
          "a call budget per run · Claude spend capped per case", 40, 350, 1350, 70)
    p.legend(40, 460, [("code", "Code, no AI"), ("haiku", "Haiku"), ("sonnet", "Sonnet"), ("vision", "Vision read")])
    return p


def proposes_decides() -> Page:
    """Agents that can't make things up: every model output passes a check in code before it counts."""
    p = Page("2 Model proposes, code decides", 1420, 760)
    p.text("<b>The model proposes</b>", 40, 30, 380, 30, "fontSize=20;")
    p.text("<b>Code checks</b>", 520, 30, 420, 30, "fontSize=20;")
    p.text("<b>Code and the officer decide</b>", 1040, 30, 340, 30, "fontSize=20;")
    rows = [
        ("sonnet", "A document type", "with a confidence", "Under 0.85 confidence: the officer reviews it"),
        ("sonnet", "Field values", "a second look for weak fields", "A second look can't overwrite a value;<br>if two readings differ, the officer decides"),
        ("haiku", "Finding ratings", "from the tools' candidates", "Can't invent a finding;<br>hard breaches stay high"),
        ("sonnet", "Hypotheses and verdicts", "across documents", "Every citation must be real; a refutation probe ran;<br>severity capped; protected attributes screened"),
        ("haiku", "Evidence requests, summary", "for the officer", "Re-scored by code; the summary<br>never feeds the score"),
    ]
    y0, step, h = 80, 120, 100
    decide = p.box("noai", "Decided", "<br>The risk score: computed by code<br><br>Unverified verdicts: discarded, never shown<br><br>"
                   "Approve or decline: only the officer", 1040, y0, 340, step * 4 + h, tag="NO AI")
    for i, (kind, title, detail, check) in enumerate(rows):
        y = y0 + i * step
        model = p.box(kind, title, detail, 40, y, 380, h)
        code = p._add(f"<font style='font-size:15px'>{check}</font>", BOX.format(*KIND["code"]), 520, y, 420, h)
        p.across(model, code, y + 50)
        p.across(code, decide, y + 50)
    p.legend(40, 700, [("sonnet", "Sonnet"), ("haiku", "Haiku"), ("code", "Code"), ("noai", "No AI")])
    return p


def one_chart() -> Page:
    """Portability: the chart that runs production is the one a bank's platform team would install."""
    p = Page("3 One chart, any Kubernetes", 1320, 640)
    chart = p.box("code", "One Helm chart", "deploy/helm/six-sevens<br>roles from roles.json · network policies · pod security",
                  340, 40, 600, 120)
    targets = [
        ("noai", "kind, in CI", "values-kind.yaml<br>Pub/Sub emulator, stub Supabase<br>must-pass and must-block calls", "EVERY CHART CHANGE"),
        ("gcp", "GKE Autopilot", "values-prod.yaml<br>Cloud Deploy releases<br>KEDA · Cloud Armor · Binary Authorization", "PRODUCTION TODAY"),
        ("officer", "GLDB's own Kubernetes", "its own values file<br>its ingress and secrets<br>Argo CD releases from git", "ON-PREMISES OR ANY CLOUD"),
    ]
    for i, (kind, title, detail, tag) in enumerate(targets):
        t = p.box(kind, title, detail, 40 + i * 430, 280, 380, 180, tag)
        p.elbow(chart, t, 240)
    p.bar("<b>No code changes between them:</b> the same signed images; only the values file differs", 40, 510, 1240, 70)
    return p


def release_gates() -> Page:
    """Secure releases: a push reaches production only through these gates, and git records what runs."""
    p = Page("4 Release gates", 1540, 720)
    w, h, xs = 320, 150, [40, 420, 800, 1180]  # 60 apart
    top = [
        p.event("<b>Green push to main</b><br><font style='font-size:14px'>the merge is the approval</font>", xs[0], 60, w, h),
        p.box("code", "CI gates", "tests · 85% coverage · Playwright<br>Checkov · pip-audit · npm audit<br>gitleaks · CodeQL · Snyk", xs[1], 60, w, h),
        p.box("code", "Build and scan", "one image per service<br>Trivy: our images block<br>on a fixable high", xs[2], 60, w, h),
        p.box("code", "Sign", "cosign signature<br>SBOM + SLSA provenance<br>one Cloud KMS key", xs[3], 60, w, h),
    ]
    bottom = [  # right to left
        p.box("gcp", "Cloud Deploy", "renders the chart by digest<br>records the rollout", xs[3], 320, w, h),
        p.box("gcp", "Binary Authorization", "the cluster admits only<br>images the deploy attested", xs[2], 320, w, h),
        p.box("gcp", "Live-site checks", "waits for the site and Grafana<br>checks through Kong", xs[1], 320, w, h),
        p.box("code", "Recorded in git", "CI commits the digests<br>Argo CD shows Synced, or drift", xs[0], 320, w, h),
    ]
    for a, b in zip(top, top[1:]):
        p.across(a, b, 130)
    p.vertical(top[3], bottom[0], xs[3] + 160)
    for a, b in zip(bottom, bottom[1:]):
        p.across(a, b, 390)
    rollback = p.box("fail", "Check fails?", "Cloud Deploy rolls back<br>to the last release, in one step", xs[1], 540, w, 120)
    p.vertical(bottom[2], rollback, xs[1] + 160, dashed=True)
    p.text("Each gate stops the release; nothing reaches the cluster unsigned.", xs[2], 570, 700, 60,
           "fontSize=16;fontColor=#666666;verticalAlign=middle;")
    return p


pages = [cost_ladder(), proposes_decides(), one_chart(), release_gates()]
OUT.write_text('<mxfile host="app.diagrams.net">' + "".join(pg.xml() for pg in pages) + "</mxfile>", encoding="utf-8")
print(f"wrote {OUT} with {len(pages)} pages")
